// Knowledge action triggers in hooks (docs/KNOWLEDGE.md section B): each channel fires on a match and stays quiet on a near miss, in
// shadow and in active mode, through the hook entries that carry it (advisory-b.mjs for session-start, prompt, event-turn and
// after-tool; subagent-context.mjs for before-tool). Built-in records are left out of the store (AGENT_COMPANION_KNOWLEDGE_BUILTINS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, readJsonl, decisionOf, PLUGIN_ROOT, childEnv } from './helpers.mjs';
import { knowledgePath, addDenyOverrides, denyOverrides } from '../hooks/lib/knowledge-store.mjs';
import { project } from '../scripts/lib/knowledge-cost.mjs';

const ADVISORY = 'hooks/advisory-b.mjs';
const BEFORE = 'hooks/subagent-context.mjs';
const CAPTURE = 'hooks/knowledge-capture.mjs';
const MODE_ENV = 'CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS';
const base = { kind: 'rule', scope: { level: 'global' }, status: 'active', enforce: 'remind', source: { by: 'operator', at: '2026-12-01T00:00:00.000Z' } };
const RECORDS = [
  { ...base, id: 'on-start', text: 'START-TEXT start of session note', triggers: [{ on: 'session-start' }], enforce: 'inform' },
  { ...base, id: 'on-prompt', text: 'PROMPT-TEXT mind the frobnicate step', triggers: [{ on: 'prompt', match: 'frobnicate' }] },
  { ...base, id: 'on-event', text: 'EVENT-TEXT an event turn happened', triggers: [{ on: 'event-turn' }] },
  { ...base, id: 'on-tool', text: 'BEFORE-TEXT check widgetctl first', triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bwidgetctl\\b' }] },
  { ...base, id: 'on-after', text: 'AFTER-TEXT zeta failed once', triggers: [{ on: 'after-tool', tool: '^Bash$', result: 'ZETA-FAILED' }] },
  { ...base, id: 'guard-one', text: 'GUARD-TEXT never run gadgetctl', enforce: 'guard', triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bgadgetctl\\b' }] },
  { ...base, id: 'on-frust', text: 'FRUSTRATION-TEXT slow down and reread the brief', enforce: 'inform', triggers: [{ on: 'frustration' }] },
  { ...base, id: 'first-deny', text: 'DENYFIRST-TEXT read the doc first', deny_first: true, repeat: 'every', triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bsprocketctl\\b' }] },
];

let seq = 0;
const sid = () => `sess-kh-${process.pid}-${(seq += 1)}`;

function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}
const withFx = (fn, records = RECORDS) => async () => {
  const fx = makeFixture();
  try { seed(records); await fn(fx); } finally { fx.cleanup(); }
};
const firesOf = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'));
const errorsOf = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-errors.jsonl'));
const envFor = (mode) => ({ [MODE_ENV]: mode, AGENT_COMPANION_KNOWLEDGE_BUILTINS: 'off' });
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext || '';
const reasonOf = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';

// One call per channel; `hit` fires the record named by `id`, `miss` is the near miss.
const CHANNELS = {
  'session-start': {
    id: 'on-start', text: 'START-TEXT',
    call: (fx, s, mode) => runHook(ADVISORY, { session_id: s, cwd: fx.dir, hook_event_name: 'SessionStart', source: 'startup' }, { args: ['--event', 'session-start'], env: envFor(mode) }),
    hit: {}, miss: null, // no near miss for a record that listens to every session start: the record is off instead (see the off test)
  },
  prompt: {
    id: 'on-prompt', text: 'PROMPT-TEXT',
    call: (fx, s, mode, v) => runHook(ADVISORY, { session_id: s, cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt: v }, { args: ['--event', 'user-prompt'], env: envFor(mode) }),
    hit: 'please frobnicate the build', miss: 'please frobnicat the build',
  },
  'event-turn': {
    id: 'on-event', text: 'EVENT-TEXT',
    call: (fx, s, mode, v) => runHook(ADVISORY, { session_id: s, cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt: v }, { args: ['--event', 'user-prompt'], env: envFor(mode) }),
    hit: '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>', miss: 'typed by the operator, not an event',
  },
  frustration: {
    id: 'on-frust', text: 'FRUSTRATION-TEXT',
    call: (fx, s, mode, v) => runHook(CAPTURE, { session_id: s, cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt: v }, { args: ['--event', 'prompt'], env: envFor(mode) }),
    hit: 'I told you to stop doing that', miss: 'please carry on with the plan',
  },
  'before-tool': {
    id: 'on-tool', text: 'BEFORE-TEXT',
    call: (fx, s, mode, v) => runHook(BEFORE, { session_id: s, cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: v } }, { env: envFor(mode) }),
    hit: 'widgetctl --status', miss: 'widgetctlx --status',
  },
  'after-tool': {
    id: 'on-after', text: 'AFTER-TEXT',
    call: (fx, s, mode, v) => runHook(ADVISORY, { session_id: s, cwd: fx.dir, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'run it' }, tool_response: { stdout: v, stderr: '' } }, { args: ['--event', 'tick'], env: envFor(mode) }),
    hit: 'step 3 ZETA-FAILED here', miss: 'step 3 passed',
  },
};

for (const [channel, c] of Object.entries(CHANNELS)) {
  test(`${channel}: a matching event injects in active mode and logs one live row`, withFx((fx) => {
    const s = sid();
    const r = c.call(fx, s, 'active', c.hit);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(ctxOf(r).includes(c.text), `${channel}: expected ${c.text} in ${JSON.stringify(r.stdout).slice(0, 300)}`);
    const rows = firesOf(fx).filter((x) => x.id === c.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel, channel);
    assert.equal(rows[0].shadow, false);
    assert.equal(rows[0].would_deny, false);
    assert.equal(rows[0].session_id, s);
  }));

  test(`${channel}: shadow mode injects nothing and still logs a shadow row`, withFx((fx) => {
    const r = c.call(fx, sid(), 'shadow', c.hit);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!ctxOf(r).includes(c.text), 'shadow must not inject');
    assert.ok(!reasonOf(r).includes(c.text), 'shadow must not deny');
    const rows = firesOf(fx).filter((x) => x.id === c.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].shadow, true);
    assert.equal(rows[0].channel, channel);
    assert.ok(rows[0].chars > 0);
  }));

  if (c.miss !== null) {
    for (const mode of ['shadow', 'active']) {
      test(`${channel}: a near miss fires nothing in ${mode} mode`, withFx((fx) => {
        const r = c.call(fx, sid(), mode, c.miss);
        assert.equal(r.status, 0, r.stderr);
        assert.ok(!ctxOf(r).includes(c.text));
        assert.deepEqual(firesOf(fx).filter((x) => x.id === c.id), []);
      }));
    }
  }
}

test('mode off: nothing fires, nothing is logged', withFx((fx) => {
  for (const [channel, c] of Object.entries(CHANNELS)) {
    const r = c.call(fx, sid(), 'off', c.hit);
    assert.equal(r.status, 0, `${channel}: ${r.stderr}`);
    assert.ok(!ctxOf(r).includes(c.text), channel);
  }
  assert.deepEqual(firesOf(fx), []);
}));

test('before-tool: a guard denies in active mode; shadow only logs would_deny', withFx((fx) => {
  const live = runHook(BEFORE, { session_id: sid(), cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envFor('active') });
  assert.equal(decisionOf(live.json), 'deny');
  assert.ok(reasonOf(live).includes('GUARD-TEXT'));
  const shadow = runHook(BEFORE, { session_id: sid(), cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envFor('shadow') });
  assert.notEqual(decisionOf(shadow.json), 'deny');
  assert.ok(!ctxOf(shadow).includes('GUARD-TEXT'));
  const near = runHook(BEFORE, { session_id: sid(), cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'gadget status' } }, { env: envFor('active') });
  assert.notEqual(decisionOf(near.json), 'deny');
  const rows = firesOf(fx).filter((x) => x.id === 'guard-one');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((x) => [x.shadow, x.would_deny]), [[false, true], [true, true]]);
}));

test('deny cap: a guard denies every match; only deny_first stops at 3 denies, then its text is injected', withFx((fx) => {
  const s = sid();
  const call = (command) => runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Bash', tool_input: { command } }, { env: envFor('active') });
  for (let i = 1; i <= 3; i += 1) {
    const r = call(`sprocketctl ${i}`); // deny_first carries the retry line
    assert.equal(decisionOf(r.json), 'deny', `sprocketctl ${i}`);
    assert.match(reasonOf(r), /DENYFIRST-TEXT[\s\S]*Retry the same call unchanged/);
  }
  const past = call('sprocketctl 4');
  assert.notEqual(decisionOf(past.json), 'deny');
  assert.ok(ctxOf(past).includes('DENYFIRST-TEXT'));
  for (let i = 1; i <= 5; i += 1) { // the guard is not capped: the 4th, 5th ... guarded action is still denied
    const g = call(`gadgetctl ${i}`);
    assert.equal(decisionOf(g.json), 'deny', `gadgetctl ${i}`);
    assert.ok(reasonOf(g).includes('GUARD-TEXT'));
  }
  // a new session starts a fresh deny_first cap
  assert.equal(decisionOf(runHook(BEFORE, { session_id: sid(), cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'sprocketctl 1' } }, { env: envFor('active') }).json), 'deny');
}));

test('once: a remind record is told once per session and agent', withFx((fx) => {
  const s = sid();
  const call = (command) => runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Bash', tool_input: { command } }, { env: envFor('active') });
  assert.ok(ctxOf(call('widgetctl a')).includes('BEFORE-TEXT'));
  assert.ok(!ctxOf(call('widgetctl b')).includes('BEFORE-TEXT'));
  assert.equal(firesOf(fx).filter((x) => x.id === 'on-tool').length, 1);
}));

test('nothing fires: no output, no fire log, no state file', withFx((fx) => {
  const s = sid();
  const r = runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Read', tool_input: { file_path: 'a.txt' } }, { env: envFor('active') });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '');
  assert.deepEqual(firesOf(fx), []);
  assert.equal(existsSync(join(fx.stateDir, `knowledge-${s}-main.json`)), false);
}));

test('an error fails open: no injection, no deny, one row in the errors log', withFx(async (fx) => {
  const prev = process.env[MODE_ENV];
  process.env[MODE_ENV] = 'active'; // the module reads the mode when it loads
  try {
    const { knowledgeBeforeTool, knowledgeAfterTool } = await import('../hooks/lib/knowledge-hook.mjs');
    const s = sid();
    const boom = { session_id: s, tool_name: 'Bash', cwd: fx.dir, get tool_input() { throw new Error('boom'); } };
    const r = await knowledgeBeforeTool(boom);
    assert.deepEqual(r, { deny: null, context: '', included: [], dropped: [] });
    assert.equal(await knowledgeAfterTool(boom), '');
    const errs = errorsOf(fx);
    assert.equal(errs.length, 2);
    assert.deepEqual(errs.map((e) => e.channel), ['before-tool', 'after-tool']);
    assert.match(errs[0].error, /boom/);
    assert.equal(errs[0].session_id, s);
    assert.deepEqual(firesOf(fx), []);
    // a payload that is not an object is also quiet
    assert.deepEqual(await knowledgeBeforeTool(null), { deny: null, context: '', included: [], dropped: [] });
  } finally {
    if (prev === undefined) delete process.env[MODE_ENV]; else process.env[MODE_ENV] = prev;
  }
}));

test('a broken knowledge file adds nothing and never denies', withFx((fx) => {
  writeFileSync(knowledgePath(), '{ not json');
  const r = runHook(BEFORE, { session_id: sid(), cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envFor('active') });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(decisionOf(r.json), 'deny');
  assert.deepEqual(firesOf(fx), []);
}));

test('fire-log rows carry the contract fields and scripts/lib/knowledge-cost.mjs parses them', withFx(async (fx) => {
  const s = sid();
  runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envFor('active') });
  runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'widgetctl go' } }, { env: envFor('shadow') });
  const rows = firesOf(fx);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    for (const k of ['ts', 'session_id', 'agent_id', 'id', 'trigger', 'channel', 'enforce', 'chars', 'would_deny', 'shadow']) assert.ok(k in row, `row lacks ${k}`);
    assert.equal(row.agent_id, ''); // the main thread
    assert.equal(typeof row.chars, 'number');
    assert.ok(Number.isFinite(Date.parse(row.ts)));
    assert.equal(row.channel, 'before-tool');
    assert.equal(row.trigger, 'Bash');
  }
  assert.equal(rows[0].enforce, 'guard');
  assert.equal(rows[0].would_deny, true);
  const out = await project({ since: '1d', file: join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'), scans: [] });
  assert.equal(out.available, true);
  assert.equal(out.fire_rows, 2);
  assert.equal(out.rows_without_chars, 0);
}));

// Legacy suppression: a standing rule an ACTIVE knowledge record names in `legacy` stops firing, in active mode only.
function legacyIds(fx, mode) {
  const rules = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'rules.mjs')).href;
  const script = `import { matchRules } from ${JSON.stringify(rules)}; process.stdout.write(JSON.stringify(matchRules({ scope: 'session-start', sessionId: 'sess-legacy' }).map((r) => r.id)));`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: fx.dir, encoding: 'utf8', windowsHide: true, env: childEnv(envFor(mode)) });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}
test('legacy suppression in matchRules happens in active mode only', withFx((fx) => {
  assert.ok(legacyIds(fx, 'shadow').includes('poll-guard-doctrine'));
  assert.ok(legacyIds(fx, 'off').includes('poll-guard-doctrine'));
  assert.ok(!legacyIds(fx, 'active').includes('poll-guard-doctrine'));
  seed([{ ...base, id: 'replaces-poll', text: 'One wait.', legacy: 'poll-guard-doctrine', status: 'pending', triggers: [{ on: 'session-start' }] }]);
  assert.ok(legacyIds(fx, 'active').includes('poll-guard-doctrine'), 'a pending record replaces nothing');
}, [{ ...base, id: 'replaces-poll', text: 'One wait.', legacy: 'poll-guard-doctrine', triggers: [{ on: 'session-start' }] }]));

test('subagents: before-tool denies and after-tool injects for a worker, with the worker agent_id in the row', withFx((fx) => {
  const s = sid();
  const agent = { agent_id: 'agent-abc123', agent_type: 'agent-companion:ac-sonnet-high' };
  const pre = runHook(BEFORE, { session_id: s, cwd: fx.dir, ...agent, tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envFor('active') });
  assert.equal(pre.status, 0, pre.stderr);
  assert.equal(decisionOf(pre.json), 'deny');
  assert.ok(reasonOf(pre).includes('GUARD-TEXT'));
  const post = runHook(ADVISORY, { session_id: s, cwd: fx.dir, ...agent, tool_name: 'Bash', tool_input: { command: 'run it' }, tool_response: { stdout: 'ZETA-FAILED', stderr: '' } }, { args: ['--event', 'tick'], env: envFor('active') });
  assert.equal(post.status, 0, post.stderr);
  assert.ok(ctxOf(post).includes('AFTER-TEXT'), post.stdout);
  assert.deepEqual(firesOf(fx).filter((x) => x.session_id === s).map((x) => x.agent_id), ['agent-abc123', 'agent-abc123']);
  // a worker's session start stays silent: that channel is the lead's
  const start = runHook(ADVISORY, { session_id: s, cwd: fx.dir, ...agent, hook_event_name: 'SessionStart', source: 'compact' }, { args: ['--event', 'session-start'], env: envFor('active') });
  assert.ok(!ctxOf(start).includes('START-TEXT'));
}));

test('frustration channel: shadow and off emit nothing at all; off also writes no telemetry', withFx((fx) => {
  const c = CHANNELS.frustration;
  for (const mode of ['shadow', 'off']) {
    const r = c.call(fx, sid(), mode, 'Remember that the queue is mandatory. I told you to stop doing that.');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '', `${mode} must emit nothing`);
  }
  const frus = join(fx.stateDir, 'telemetry', 'knowledge-frustration.jsonl');
  const rowsNow = existsSync(frus) ? readJsonl(frus) : [];
  assert.deepEqual(rowsNow.map((x) => x.shadow), [true], 'only the shadow call leaves a telemetry row');
  assert.equal(firesOf(fx).filter((x) => x.id === 'on-frust').length, 1, 'only the shadow call leaves a fire row');
  const live = c.call(fx, sid(), 'active', 'I told you to stop doing that');
  assert.ok(ctxOf(live).includes('FRUSTRATION-TEXT') && ctxOf(live).includes('refine'));
}));

test('one frustration injection per prompt: struggle detector yields its context line to the capture hook in active mode', withFx((fx) => {
  const s = sid();
  const STRUGGLE = 'hooks/struggle-detector.mjs';
  const prompts = ['No, I said the other folder.', 'I told you to stop doing that, why did you edit it?'];
  const counts = {};
  for (const mode of ['active', 'shadow']) {
    const sess = `${s}-${mode}`;
    let injected = 0;
    for (const prompt of prompts) {
      const payload = { session_id: sess, cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt };
      const a = runHook(STRUGGLE, payload, { env: envFor(mode) });
      const b = runHook(CAPTURE, payload, { args: ['--event', 'prompt'], env: envFor(mode) });
      const n = [a, b].filter((r) => /Frustration signal|struggl|refine/i.test(ctxOf(r))).length;
      assert.ok(n <= 1, `${mode}: ${prompt} produced ${n} frustration injections`);
      injected += n;
    }
    counts[mode] = injected;
  }
  assert.ok(counts.active >= 1, 'active mode injects exactly one line on the prompts that fire');
  assert.ok(counts.shadow >= 1, 'shadow: the legacy struggle line still delivers, capture adds none');
}));

// ---- spec G.3: the heartbeat counter ---------------------------------------------------------------------------------------
const heartbeatOf = (fx) => {
  const f = join(fx.stateDir, 'telemetry', 'knowledge-hook-events.json');
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
};
const eventTotals = (hb) => {
  const t = {};
  for (const day of Object.values(hb?.days || {})) for (const [ev, e] of Object.entries(day)) t[ev] = (t[ev] || 0) + e.n;
  return t;
};

test('heartbeat: every hook event is counted even when nothing matches, with the plugin version', withFx((fx) => {
  for (const c of Object.values(CHANNELS)) if (c.miss !== null) c.call(fx, sid(), 'shadow', c.miss);
  CHANNELS['session-start'].call(fx, sid(), 'active', {});
  assert.deepEqual(firesOf(fx).filter((x) => x.id !== 'on-start'), [], 'the near misses fired nothing');
  const t = eventTotals(heartbeatOf(fx));
  for (const ev of ['prompt', 'before-tool', 'after-tool', 'session-start']) assert.ok(t[ev] >= 1, `${ev} counted: ${JSON.stringify(t)}`);
  const day = Object.values(heartbeatOf(fx).days)[0];
  assert.ok(Object.keys(day['before-tool'].vers).length === 1 && day['before-tool'].last);
}));

test('heartbeat: a repeat beat inside the gap is skipped, a new event type is recorded', withFx((fx) => {
  const s = sid();
  CHANNELS['before-tool'].call(fx, s, 'shadow', CHANNELS['before-tool'].miss);
  CHANNELS['before-tool'].call(fx, s, 'shadow', CHANNELS['before-tool'].miss);
  assert.equal(eventTotals(heartbeatOf(fx))['before-tool'], 1, 'two calls inside the gap, one recorded beat');
  CHANNELS.prompt.call(fx, s, 'shadow', CHANNELS.prompt.miss);
  assert.equal(eventTotals(heartbeatOf(fx)).prompt, 1);
}));

test('heartbeat: a write that fails (the counter path is a directory) fails open, the tool call and the fire log are unharmed', withFx((fx) => {
  mkdirSync(join(fx.stateDir, 'telemetry', 'knowledge-hook-events.json'), { recursive: true });
  const r = CHANNELS['before-tool'].call(fx, sid(), 'shadow', CHANNELS['before-tool'].hit);
  assert.ok(r !== undefined);
  assert.ok(firesOf(fx).some((x) => x.id === 'on-tool'), 'the fire was still logged');
}));

test('heartbeat: a garbled counter file (a racing writer, a torn write) is replaced, not thrown on', withFx((fx) => {
  mkdirSync(join(fx.stateDir, 'telemetry'), { recursive: true });
  writeFileSync(join(fx.stateDir, 'telemetry', 'knowledge-hook-events.json'), '{"days": {"2026-01-01": ');
  CHANNELS['before-tool'].call(fx, sid(), 'shadow', CHANNELS['before-tool'].miss);
  assert.equal(eventTotals(heartbeatOf(fx))['before-tool'], 1);
}));

test('heartbeat: off mode writes no counter', withFx((fx) => {
  for (const c of Object.values(CHANNELS)) c.call(fx, sid(), 'off', c.hit);
  assert.equal(heartbeatOf(fx), null);
}));

// ---- spec H.3: a deny_first record switched to injection ----------------------------------------------------------------
test('deny overrides: a deny_first record listed by the cost command is injected instead of denied; guards stay denied', withFx((fx) => {
  const call = (command, s) => runHook(BEFORE, { session_id: s, cwd: fx.dir, tool_name: 'Bash', tool_input: { command } }, { env: envFor('active') });
  assert.equal(decisionOf(call('sprocketctl 1', sid()).json), 'deny');
  assert.deepEqual(addDenyOverrides(['first-deny', 'guard-one']).added, ['first-deny', 'guard-one']);
  assert.deepEqual([...denyOverrides()].sort(), ['first-deny', 'guard-one']);
  const s = sid();
  const r = call('sprocketctl 1', s);
  assert.notEqual(decisionOf(r.json), 'deny');
  assert.ok(ctxOf(r).includes('DENYFIRST-TEXT'));
  const row = firesOf(fx).filter((x) => x.id === 'first-deny').pop();
  assert.equal(row.would_deny, false);
  assert.equal(decisionOf(call('gadgetctl 1', s).json), 'deny', 'a guard is never switched');
}));

test('event-turn: a trigger with a match fires only when the event turn text carries it', withFx((fx) => {
  const call = (body) => runHook(ADVISORY, { session_id: sid(), cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt: body }, { args: ['--event', 'user-prompt'], env: envFor('active') });
  const wrap = (inner) => `<task-notification>\n<task-id>t1</task-id>\n${inner}\n</task-notification>`;
  assert.ok(ctxOf(call(wrap('DONE: built it\nCLOUD-TEST: feat/x ' + 'b'.repeat(40) + ' unit'))).includes('EVENT-MATCH-TEXT'));
  assert.ok(!ctxOf(call(wrap('DONE: built it'))).includes('EVENT-MATCH-TEXT'));
}, [{ ...base, id: 'on-event-match', text: 'EVENT-MATCH-TEXT', triggers: [{ on: 'event-turn', match: String.raw`(?:^|[\r\n>])[ \t]*CLOUD-TEST:[ \t]+\S+[ \t]+[0-9a-f]{40}\b` }] }]));
