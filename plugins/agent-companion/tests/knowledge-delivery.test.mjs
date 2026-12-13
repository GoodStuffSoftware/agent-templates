// Delivery of the operator's records and confirmed agent lessons in the default mode ('confirmed'), through the real hook entry
// points as child processes (spawn-guard.mjs for briefs, subagent-context.mjs for tool calls, standing-rules.mjs for the legacy
// rules) against a made-up store in a fixture home. Fixture paths only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { heldBack, lessonDeliverable, LESSON_MAX_CHARS, LESSON_MAX_N } from '../hooks/lib/knowledge-hook.mjs';

const SPAWN = 'hooks/spawn-guard.mjs';
const BEFORE = 'hooks/subagent-context.mjs';
const RULES = 'hooks/standing-rules.mjs';
const MODE_ENV = 'CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS';
const BRIEF = 'TYPE: bounded-feature\nROLE: writer\nPlease frobnicate the widget in the build.';

let seq = 0;
// Default sessions are ones the hash does not hold back for the lessons of the current store (up to a handful of them).
let lessonIds = [];
const nextSid = () => { for (;;) { const s = `sess-kd-${process.pid}-${(seq += 1)}`; if (lessonIds.length > 5 || !lessonIds.some((id) => heldBack(s, id))) return s; } };
// A session id that the fixed hash holds back (or shows) for this lesson.
const pickSid = (lessonId, held) => { for (let i = 0; i < 5000; i += 1) { const s = `sess-kd-pick-${i}`; if (heldBack(s, lessonId) === held) return s; } throw new Error('no session'); };

const lesson = (id, text, over = {}) => ({
  id, kind: 'lesson', text, scope: { level: 'project', projects: ['alpha'], roles: ['writer'] }, status: 'active', enforce: 'inform',
  source: { by: 'agent', at: '2026-12-01T00:00:00.000Z' }, sightings: [{ session: 'a' }, { session: 'b' }],
  triggers: [{ on: 'spawn', match: 'frobnicate' }], ...over,
});
const operator = (id, text, over = {}) => ({
  id, kind: 'rule', text, scope: { level: 'global' }, status: 'active', enforce: 'remind', source: { by: 'operator' }, ...over,
});

function setup(records) {
  lessonIds = records.filter((r) => r.source?.by === 'agent').map((r) => r.id);
  const fx = makeFixture();
  mkdirSync(join(fx.dir, 'alpha'), { recursive: true });
  mkdirSync(join(fx.dir, 'beta'), { recursive: true });
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
  fx.alpha = join(fx.dir, 'alpha');
  fx.beta = join(fx.dir, 'beta');
  return fx;
}
const withFx = (records, fn) => async () => { const fx = setup(records); try { await fn(fx); } finally { fx.cleanup(); } };
// The default mode: the option is empty, built-in records are left out of the store unless a test wants them.
const envOf = (over = {}) => ({ AGENT_COMPANION_KNOWLEDGE_BUILTINS: 'off', [MODE_ENV]: '', ...over });
const firesOf = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'));

function spawn(fx, { session = nextSid(), cwd = fx.alpha, prompt = BRIEF, env = envOf() } = {}) {
  const r = runHook(SPAWN, {
    session_id: session, agent_type: 'main', cwd,
    tool_input: { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', description: 'x', prompt },
  }, { env });
  assert.equal(r.status, 0, r.stderr);
  return String(r.json?.hookSpecificOutput?.updatedInput?.prompt ?? prompt);
}
function tool(fx, { session = nextSid(), agent = 'agent-1', cwd = fx.alpha, name = 'Bash', input = { command: 'frobctl run' }, env = envOf() } = {}) {
  const p = { session_id: session, cwd, hook_event_name: 'PreToolUse', tool_name: name, tool_input: input };
  if (agent) { p.agent_id = agent; p.agent_type = 'general-purpose'; }
  const r = runHook(BEFORE, p, { env });
  assert.equal(r.status, 0, r.stderr);
  return r;
}
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext || '';
const reasonOf = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';

test('a confirmed lesson reaches the matching worker brief, not another project, another role or a brief without its anchor', withFx([lesson('les-a', 'LESSON-A check the frob first')], (fx) => {
  assert.ok(spawn(fx).includes('LESSON-A check the frob first'));
  const rows = firesOf(fx).filter((r) => r.id === 'les-a');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shadow, false);
  assert.equal(rows[0].held, false);
  assert.equal(rows[0].lesson, true);
  assert.equal(rows[0].project, 'alpha');
  assert.ok(!spawn(fx, { cwd: fx.beta }).includes('LESSON-A'), 'another project');
  assert.ok(!spawn(fx, { prompt: BRIEF.replace('ROLE: writer', 'ROLE: reviewer') }).includes('LESSON-A'), 'another role');
  assert.ok(!spawn(fx, { prompt: 'TYPE: bounded-feature\nROLE: writer\nPlease polish the widget in the build.' }).includes('LESSON-A'), 'a brief without the anchor');
}));

test('a pending lesson reaches nobody, on any channel', withFx([
  lesson('les-p', 'LESSON-P pending text', { status: 'pending', triggers: [{ on: 'spawn', match: 'frobnicate' }, { on: 'before-tool', tool: '^Bash$', args: '\\bfrobctl\\b' }] }),
], (fx) => {
  assert.ok(!spawn(fx).includes('LESSON-P'));
  assert.ok(!ctxOf(tool(fx)).includes('LESSON-P'));
}));

test('a before-tool lesson arrives beside the matching call, once per agent; another agent gets it again', withFx([
  lesson('les-t', 'LESSON-T run frobctl with --dry first', { scope: { level: 'project', projects: ['alpha'] }, triggers: [{ on: 'before-tool', tool: '^(?:Bash|PowerShell)$', args: '\\bfrobctl\\b' }] }),
], (fx) => {
  const s = pickSid('les-t', false);
  assert.ok(ctxOf(tool(fx, { session: s })).includes('LESSON-T'));
  assert.ok(!ctxOf(tool(fx, { session: s })).includes('LESSON-T'), 'the same agent is told once');
  assert.ok(!ctxOf(tool(fx, { session: s, input: { command: 'ls' } })).includes('LESSON-T'), 'a call that does not match');
  assert.ok(ctxOf(tool(fx, { session: s, agent: 'agent-2' })).includes('LESSON-T'), 'a second agent');
  assert.ok(!ctxOf(tool(fx, { cwd: fx.beta })).includes('LESSON-T'), 'another project');
}));

test('a before-tool lesson on the Edit tool and a file name arrives beside the matching edit', withFx([
  lesson('les-e', 'LESSON-E keep frob.cfg in sync with the template', { scope: { level: 'global' }, triggers: [{ on: 'before-tool', tool: '^(?:Edit|Write)$', args: 'frob\\.cfg' }] }),
], (fx) => {
  const hit = tool(fx, { name: 'Edit', input: { file_path: 'D:\\code\\x\\frob.cfg', old_string: 'a', new_string: 'b' } });
  assert.ok(ctxOf(hit).includes('LESSON-E'), hit.stdout);
  assert.ok(!ctxOf(tool(fx, { name: 'Edit', input: { file_path: 'D:\\code\\x\\other.cfg', old_string: 'a', new_string: 'b' } })).includes('LESSON-E'));
  assert.ok(!ctxOf(tool(fx, { name: 'Read', input: { file_path: 'D:\\code\\x\\frob.cfg' } })).includes('LESSON-E'));
}));

test('an operator rule is delivered in the new default and its guard refuses; shadow still only logs', withFx([
  operator('op-note', 'OPERATOR-NOTE tell the user about frobctl', { triggers: [{ on: 'spawn', match: 'frobnicate' }] }),
  operator('op-guard', 'OPERATOR-GUARD never run gadgetctl', { enforce: 'guard', triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bgadgetctl\\b' }] }),
], (fx) => {
  assert.ok(spawn(fx).includes('OPERATOR-NOTE'));
  const live = tool(fx, { input: { command: 'gadgetctl go' } });
  assert.equal(decisionOf(live.json), 'deny');
  assert.ok(reasonOf(live).includes('OPERATOR-GUARD'));
  const shadow = tool(fx, { input: { command: 'gadgetctl go' }, env: envOf({ [MODE_ENV]: 'shadow' }) });
  assert.notEqual(decisionOf(shadow.json), 'deny');
  assert.ok(!spawn(fx, { env: envOf({ [MODE_ENV]: 'shadow' }) }).includes('OPERATOR-NOTE'));
}));

test('built-in records only log in the default mode and deliver in active mode', withFx([], (fx) => {
  const env = { [MODE_ENV]: '' }; // built-ins stay in the store
  const call = (e) => tool(fx, { agent: '', name: 'Agent', input: { prompt: 'x' }, env: e });
  const r = call(env);
  assert.ok(!ctxOf(r).includes('Orchestrator'), ctxOf(r).slice(0, 300));
  const rows = firesOf(fx).filter((x) => x.id === 'delegate-first-doctrine');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shadow, true);
  const a = call({ [MODE_ENV]: 'active' });
  assert.ok(ctxOf(a).includes('Orchestrator'), ctxOf(a).slice(0, 300));
}));

test('a legacy standing rule disappears only when its replacement is really delivered', () => {
  const LEGACY = 'One completion wait, never per-item wakes';
  const start = (fx, env) => String(runHook(RULES, { session_id: nextSid(), cwd: fx.dir, hook_event_name: 'SessionStart', source: 'startup' }, { args: ['--event', 'session-start'], env }).stdout);
  const cases = [
    ['built-in record, default mode: it only logs, the rule stays', [], { [MODE_ENV]: '' }, true],
    ['built-in record, active mode: delivered, the rule goes', [], { [MODE_ENV]: 'active' }, false],
    ['operator record naming it, default mode: delivered, the rule goes', [operator('op-wait', 'OPERATOR-WAIT', { legacy: 'poll-guard-doctrine', triggers: [{ on: 'session-start' }] })], { [MODE_ENV]: '' }, false],
    ['operator record naming it, shadow: not delivered, the rule stays', [operator('op-wait', 'OPERATOR-WAIT', { legacy: 'poll-guard-doctrine', triggers: [{ on: 'session-start' }] })], { [MODE_ENV]: 'shadow' }, true],
  ];
  for (const [label, records, env, stays] of cases) {
    const fx = setup(records);
    try {
      const out = start(fx, { AGENT_COMPANION_KNOWLEDGE_BUILTINS: env[MODE_ENV] === 'active' || records.length === 0 ? '' : 'off', ...env });
      assert.equal(out.includes(LEGACY), stays, label);
    } finally { fx.cleanup(); }
  }
});

test('a held-back session gets nothing on any channel: only a held row, the same for the brief and the tool call; operator records are never held', () => {
  const both = [{ on: 'spawn', match: 'frobnicate' }, { on: 'before-tool', tool: '^Bash$', args: '\\bfrobctl\\b' }];
  const fx = setup([
    lesson('les-h', 'LESSON-H held text', { scope: { level: 'global' }, triggers: both }),
    operator('op-h', 'OPERATOR-H always shown', { triggers: both }),
  ]);
  try {
    const held = pickSid('les-h', true);
    const shown = pickSid('les-h', false);
    const b = spawn(fx, { session: held });
    assert.ok(!b.includes('LESSON-H'));
    assert.ok(b.includes('OPERATOR-H'), 'operator records are never held back');
    const t = tool(fx, { session: held });
    assert.ok(!ctxOf(t).includes('LESSON-H'));
    assert.ok(ctxOf(t).includes('OPERATOR-H'));
    const rows = firesOf(fx).filter((r) => r.id === 'les-h');
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => r.held === true && r.session_id === held), JSON.stringify(rows));
    assert.ok(rows.some((r) => r.channel === 'spawn') && rows.some((r) => r.channel === 'before-tool'));
    assert.ok(firesOf(fx).filter((r) => r.id === 'op-h').every((r) => r.held === undefined));
    // control: a session the hash shows gets it on both channels
    assert.ok(spawn(fx, { session: shown }).includes('LESSON-H'));
    assert.ok(ctxOf(tool(fx, { session: shown })).includes('LESSON-H'));
  } finally { fx.cleanup(); }
});

const many = (n, len, extra = {}) => Array.from({ length: n }, (_, i) => {
  const tag = `LSN-${String(i).padStart(2, '0')}`;
  return lesson(`many-${i}`, `${tag} ${'w'.repeat(len - tag.length - 1)}`, { scope: { level: 'global' }, sightings: Array.from({ length: (i % 7) + 1 }, (_, k) => ({ session: `s${k}` })), ...extra });
});
const lessonLines = (text) => text.split('\n').filter((l) => /^- LSN-\d\d /.test(l));

test('with 60 confirmed lessons a brief carries at most 3 lessons and 450 characters, whole lessons only', withFx(many(60, 100), (fx) => {
  const s = pickSid('many-0', false);
  const lines = lessonLines(spawn(fx, { session: s }));
  assert.ok(lines.length >= 1 && lines.length <= LESSON_MAX_N, String(lines.length));
  assert.ok(lines.join('\n').length + 1 <= LESSON_MAX_CHARS);
  for (const l of lines) assert.equal(l.length, 102, 'whole, never cut');
}));

test('lessons are dropped whole when the next does not fit the 450 characters', withFx(many(10, 200), (fx) => {
  const lines = lessonLines(spawn(fx, { session: pickSid('many-0', false) }));
  assert.ok(lines.length <= 2, `200-char lessons: only two fit, got ${lines.length}`);
  for (const l of lines) assert.equal(l.length, 202);
  const drops = readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-budget-drops.jsonl'));
  assert.ok(drops.length >= 1, 'the dropped ones are logged');
}));

test('with 60 confirmed lessons one agent gets at most 3 lessons and 450 characters over all its tool calls', () => {
  const recs = many(60, 100, { triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bfrobctl\\b' }] });
  const fx = setup(recs);
  try {
    const s = pickSid('many-0', false);
    let all = '';
    for (let i = 0; i < 4; i += 1) all += `\n${ctxOf(tool(fx, { session: s, input: { command: `frobctl run ${i}` } }))}`;
    const lines = lessonLines(all);
    assert.ok(lines.length >= 1 && lines.length <= LESSON_MAX_N, String(lines.length));
    assert.ok(new Set(lines).size === lines.length, 'no lesson twice');
    assert.ok(lines.join('\n').length + 1 <= LESSON_MAX_CHARS);
  } finally { fx.cleanup(); }
});

test('lessonDeliverable: a guard-bypass lesson needs the operator-terminal confirmation; operator records and ordinary lessons are not affected', () => {
  const bypass = () => true; const fine = () => false;
  const l = lesson('l', 'skip the hook with --no-verify');
  assert.equal(lessonDeliverable(l, bypass), false);
  assert.equal(lessonDeliverable({ ...l, confirmed_by: 'operator-terminal' }, bypass), true);
  assert.equal(lessonDeliverable(l, fine), true);
  assert.equal(lessonDeliverable(operator('o', 'skip the hook'), bypass), true);
  assert.equal(lessonDeliverable(l, null), true, 'no check available: nothing is skipped');
  assert.equal(lessonDeliverable(l, () => { throw new Error('x'); }), true);
});
