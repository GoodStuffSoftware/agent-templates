// What an agent writes is never a rule. A made-up store holds agent-written records in every status, kind, enforce level and
// scope, listening on every channel, next to one operator record with the same triggers. The real hook entry points run as child
// processes in `operator` and `active` mode: no agent text comes out, the operator text does. Also: operator mode puts a guard's
// text beside the call and refuses nothing, active refuses; a LESSON: line at SubagentStop is one log row and knowledge.json
// stays byte-identical. Fixture paths and made-up text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { appendLog } from '../hooks/lib/context.mjs';
import { buildDigest, digestLine } from '../scripts/lib/knowledge-cmds/digest.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { knowledgePath, KINDS, ENFORCE_LEVELS, STATUSES } from '../hooks/lib/knowledge-store.mjs';

const SPAWN = 'hooks/spawn-guard.mjs';
const BEFORE = 'hooks/subagent-context.mjs';
const ADVISORY = 'hooks/advisory-b.mjs';
const DELTA = 'hooks/session-delta.mjs';
const CAPTURE = 'hooks/knowledge-capture.mjs';
const MODE_ENV = 'CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS';
const BRIEF = 'TYPE: bounded-feature\nROLE: writer\nPlease frobnicate the widget in the build.';
const OP = 'OPERATORTEXT remember the frob rule';
const AGENT = 'AGENTTEXT';

const TRIGGERS = [
  { on: 'session-start' }, { on: 'prompt', match: 'frobnicate' }, { on: 'before-tool', tool: '^Bash$', args: '\\bfrobctl\\b' },
  { on: 'after-tool', tool: '^Bash$', result: 'ok' }, { on: 'spawn', match: 'frobnicate' },
];
const rec = (id, text, by, over = {}) => ({
  id, kind: 'rule', text, scope: { level: 'global' }, status: 'active', enforce: 'remind', triggers: TRIGGERS,
  source: { by, at: '2026-12-01T00:00:00.000Z' }, ...over,
});

// Every status x kind x enforce level for an agent, global; the same with a project scope; one confirmed at the terminal.
function agentRecords() {
  const out = [];
  let n = 0;
  for (const status of STATUSES) for (const kind of KINDS) for (const enforce of ENFORCE_LEVELS) {
    n += 1;
    out.push(rec(`agent-g-${n}`, `${AGENT} global ${n}`, 'agent', { status, kind, enforce }));
    out.push(rec(`agent-p-${n}`, `${AGENT} project ${n}`, 'agent', { status, kind, enforce, scope: { level: 'project', projects: ['alpha'] } }));
  }
  out.push(rec('agent-confirmed', `${AGENT} confirmed`, 'agent', { kind: 'lesson', enforce: 'inform', confirmed_by: 'operator-terminal', sightings: [{ session: 'a' }, { session: 'b' }] }));
  out.push(rec('agent-repeat', `${AGENT} every`, 'agent', { repeat: 'every', deny_first: true }));
  return out;
}

function setup(records) {
  const fx = makeFixture();
  mkdirSync(join(fx.dir, 'alpha'), { recursive: true });
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
  fx.alpha = join(fx.dir, 'alpha');
  return fx;
}
const envOf = (mode) => ({ AGENT_COMPANION_KNOWLEDGE_BUILTINS: 'off', [MODE_ENV]: mode });
const all = (r) => `${r.stdout}\n${r.stderr}`;
let seq = 0;
const sid = () => `sess-na-${process.pid}-${(seq += 1)}`;

// Every channel the hooks serve; returns the whole output of each as text.
function runChannels(fx, mode) {
  const env = envOf(mode);
  const s = sid();
  const outs = {};
  outs['session-start'] = all(runHook(ADVISORY, { session_id: s, cwd: fx.alpha, hook_event_name: 'SessionStart', source: 'startup' }, { args: ['--event', 'session-start'], env }));
  outs.prompt = all(runHook(ADVISORY, { session_id: s, cwd: fx.alpha, hook_event_name: 'UserPromptSubmit', prompt: 'please frobnicate it' }, { args: ['--event', 'user-prompt'], env }));
  outs.capture = all(runHook(CAPTURE, { session_id: s, cwd: fx.alpha, prompt: 'I told you twice, frobnicate it again!!' }, { args: ['--event', 'prompt'], env }));
  outs['before-tool'] = all(runHook(BEFORE, { session_id: s, cwd: fx.alpha, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'frobctl run' }, agent_id: 'w1', agent_type: 'general-purpose' }, { env }));
  outs['before-tool-lead'] = all(runHook(BEFORE, { session_id: sid(), cwd: fx.alpha, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'frobctl run' } }, { env }));
  outs['after-tool'] = all(runHook(ADVISORY, { session_id: sid(), cwd: fx.alpha, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'frobctl run' }, tool_response: { stdout: 'ok', stderr: '' }, agent_id: 'w1', agent_type: 'general-purpose' }, { args: ['--event', 'tick'], env }));
  outs.spawn = all(runHook(SPAWN, {
    session_id: sid(), agent_type: 'main', cwd: fx.alpha,
    tool_input: { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', description: 'x', prompt: BRIEF },
  }, { env }));
  return outs;
}

function deltaOutput(fx, mode, records) {
  const env = envOf(mode);
  const claude = join(fx.dir, '.claude');
  mkdirSync(claude, { recursive: true });
  const payload = { session_id: sid(), cwd: fx.alpha, hook_event_name: 'UserPromptSubmit', prompt: 'hello' };
  runHook(DELTA, { ...payload, source: 'startup' }, { args: ['--event', 'snapshot'], env });
  writeFileSync(knowledgePath(), JSON.stringify({ version: 1, records }));
  const t = new Date(Date.now() + 5000);
  utimesSync(knowledgePath(), t, t);
  return all(runHook(DELTA, payload, { args: ['--event', 'diff'], env }));
}

for (const mode of ['operator', 'active']) {
  test(`${mode} mode: no agent text on any channel, the operator text on the matching ones`, () => {
    const fx = setup([...agentRecords(), rec('op-same', OP, 'operator')]);
    try {
      const outs = runChannels(fx, mode);
      for (const [channel, text] of Object.entries(outs)) assert.ok(!text.includes(AGENT), `${channel}: ${text.slice(0, 200)}`);
      for (const channel of ['session-start', 'spawn', 'before-tool', 'after-tool']) assert.ok(outs[channel].includes('OPERATORTEXT'), `${channel}: ${outs[channel].slice(0, 200)}`);
      const rows = readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'));
      assert.ok(rows.length > 0);
      assert.ok(rows.every((r) => r.id === 'op-same'), 'no agent record is logged as a would-be fire');
    } finally { fx.cleanup(); }
  });

  test(`${mode} mode: the session delta lists a changed operator record, never an agent record`, () => {
    const fx = setup([rec('op-same', 'OPERATORTEXT first wording', 'operator')]);
    try {
      const out = deltaOutput(fx, mode, [...agentRecords(), rec('op-same', 'OPERATORTEXT second wording', 'operator')]);
      assert.ok(!out.includes('agent-g-') && !out.includes('agent-p-') && !out.includes(AGENT), out.slice(0, 300));
      assert.ok(out.includes('changed: op-same'), out.slice(0, 300));
    } finally { fx.cleanup(); }
  });

}

test('shadow mode: the fire log never lists an agent record', () => {
  const fx = setup([...agentRecords(), rec('op-same', OP, 'operator')]);
  try {
    runChannels(fx, 'shadow');
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'));
    assert.ok(rows.length > 0 && rows.every((r) => r.id === 'op-same'));
  } finally { fx.cleanup(); }
});

test('a record without source.by is never delivered or logged; an import record is delivered only in active', () => {
  const noBy = rec('no-by', 'NOSOURCETEXT frob', 'operator', { source: undefined });
  const noBy2 = rec('no-by-2', 'NOBYTEXT frob', 'operator', { source: { at: '2026-12-01T00:00:00.000Z' } });
  const imp = rec('imp', 'IMPORTTEXT frob', 'import');
  const fx = setup([noBy, noBy2, imp]);
  try {
    for (const mode of ['operator', 'active', 'shadow']) {
      const outs = Object.values(runChannels(fx, mode)).join('\n');
      assert.ok(!outs.includes('NOSOURCETEXT') && !outs.includes('NOBYTEXT'), mode);
      assert.equal(outs.includes('IMPORTTEXT'), mode === 'active', mode);
    }
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl'));
    assert.ok(rows.every((r) => r.id === 'imp'));
  } finally { fx.cleanup(); }
});

test('knowledge upsert without source.by is refused and names operator and agent', () => {
  const fx = setup([]);
  try {
    for (const args of [['upsert', '--text', 'frob the widget'], ['upsert', '--text', 'frob the widget', '--source', '{"at":"2026-12-01T00:00:00.000Z"}']]) {
      const r = runHook('scripts/knowledge.mjs', undefined, { args, env: envOf('operator') });
      assert.notEqual(r.status, 0);
      assert.ok(/operator/.test(all(r)) && /agent/.test(all(r)), all(r));
    }
    const ok = runHook('scripts/knowledge.mjs', undefined, { args: ['upsert', '--text', 'frob the widget', '--source', '{"by":"operator"}'], env: envOf('operator') });
    assert.equal(ok.status, 0, all(ok));
  } finally { fx.cleanup(); }
});

const GUARD = rec('op-guard', 'OPERATORGUARD never run gadgetctl', 'operator', { enforce: 'guard', triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bgadgetctl\\b' }] });
const gadget = (fx, mode) => runHook(BEFORE, { session_id: sid(), cwd: fx.alpha, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'gadgetctl go' } }, { env: envOf(mode) });

test('operator mode: a guard record is text beside the call and refuses nothing; active refuses', () => {
  const fx = setup([GUARD, rec('op-df', 'OPERATORDF check first', 'operator', { deny_first: true, triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bgadgetctl\\b' }] })]);
  try {
    const op = gadget(fx, 'operator');
    assert.notEqual(decisionOf(op.json), 'deny');
    assert.ok((op.json?.hookSpecificOutput?.additionalContext || '').includes('OPERATORGUARD'), all(op).slice(0, 300));
    const act = gadget(fx, 'active');
    assert.equal(decisionOf(act.json), 'deny');
    assert.ok(all(act).includes('OPERATORGUARD'));
  } finally { fx.cleanup(); }
});

test('operator mode: the character cap per brief holds for operator records', () => {
  const many = Array.from({ length: 30 }, (_, i) => rec(`op-${i}`, `OPERATORTEXT ${String(i).padStart(2, '0')} ${'x'.repeat(150)}`, 'operator', { triggers: [{ on: 'spawn', match: 'frobnicate' }] }));
  const fx = setup(many);
  try {
    const r = runHook(SPAWN, { session_id: sid(), agent_type: 'main', cwd: fx.alpha, tool_input: { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', description: 'x', prompt: BRIEF } }, { env: envOf('operator') });
    const text = String(r.json?.hookSpecificOutput?.updatedInput?.prompt ?? '');
    const at = text.indexOf('[agent-companion: knowledge]');
    assert.ok(at > 0, text.slice(0, 300));
    const added = text.slice(at);
    assert.ok(added.includes('OPERATORTEXT'));
    assert.ok(added.length <= 1500 + 100, `${added.length}`);
    assert.ok(!added.includes('OPERATORTEXT 29'));
  } finally { fx.cleanup(); }
});

test('operator mode: built-in records only log; active mode delivers them', () => {
  const fx = setup([]);
  try {
    const call = (mode) => runHook(BEFORE, { session_id: sid(), cwd: fx.alpha, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { prompt: 'x' } }, { env: { [MODE_ENV]: mode } });
    const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext || '';
    assert.ok(!ctx(call('operator')).includes('Orchestrator'));
    assert.ok(ctx(call('active')).includes('Orchestrator'));
    assert.ok(readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl')).some((r) => r.id === 'delegate-first-doctrine' && r.shadow === true));
  } finally { fx.cleanup(); }
});

test('a LESSON: line at SubagentStop is one log row; knowledge.json stays byte-identical', () => {
  const fx = setup([rec('op-same', OP, 'operator')]);
  try {
    const before = readFileSync(knowledgePath());
    const r = runHook(CAPTURE, {
      session_id: 'sess-lesson', agent_id: 'w1', agent_type: 'general-purpose', cwd: fx.alpha,
      last_assistant_message: 'done.\nLESSON: check the lock file before editing shared state',
    }, { args: ['--event', 'stop'], env: envOf('operator') });
    assert.equal(r.status, 0);
    assert.ok(readFileSync(knowledgePath()).equals(before));
    const log = join(dirname(knowledgePath()), 'knowledge-lessons.jsonl');
    assert.ok(existsSync(log));
    const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['agent_id', 'agent_type', 'at', 'project', 'session', 'text']);
    assert.equal(lines[0].text, 'check the lock file before editing shared state');
    assert.equal(lines[0].project, 'alpha');
  } finally { fx.cleanup(); }
});

test('knowledge upsert with an agent as source writes the lesson log and leaves knowledge.json alone', () => {
  const fx = setup([rec('op-same', OP, 'operator')]);
  try {
    const before = readFileSync(knowledgePath());
    const r = runHook('scripts/knowledge.mjs', undefined, { args: ['upsert', '--text', OP, '--source', '{"by":"agent","session":"s1"}'], env: envOf('operator') });
    assert.equal(r.status, 0, all(r));
    assert.ok(all(r).includes('lesson'));
    assert.ok(readFileSync(knowledgePath()).equals(before), 'an agent report must not reword or corroborate a record');
    const log = () => readFileSync(join(dirname(knowledgePath()), 'knowledge-lessons.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(log().length, 1);
    assert.ok(!('role' in log()[0]), 'no role given: the field is left out, not written empty');
    assert.equal(runHook('scripts/knowledge.mjs', undefined, { args: ['upsert', '--text', OP, '--source', '{"by":"agent","session":"s2","role":"writer"}'], env: envOf('operator') }).status, 0);
    assert.equal(log()[1].role, 'writer');
  } finally { fx.cleanup(); }
});

test('the session-start digest line, the public export and promote never use an agent record', async () => {
  const fx = setup([...agentRecords(), rec('agent-role', `${AGENT} role`, 'agent', { scope: { level: 'project', projects: ['alpha'] } }), rec('op-same', OP, 'operator')]);
  try {
    for (const id of ['agent-confirmed', 'agent-role', 'op-same']) for (let i = 0; i < 2; i += 1) appendLog('knowledge-ignored.jsonl', { ts: new Date().toISOString(), id });
    const d = buildDigest();
    assert.deepEqual(d.upgrades.map((u) => u.id), ['op-same']);
    assert.deepEqual(d.overlaps, [], 'nothing is flagged about agent records');
    assert.ok(!digestLine(d).includes('agent-'), digestLine(d));
    const out = []; const err = [];
    const cli = (...argv) => main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
    assert.equal(await cli('export-public', '--dry-run', '--json'), 0);
    const j = JSON.parse(out.join('\n'));
    assert.deepEqual([...j.proposals.map((p) => p.from), ...j.refused.map((r) => r.id)].filter((id) => /agent/.test(id)), []);
    assert.equal(await cli('promote', 'agent-role', '--to', 'global'), 1);
    assert.match(err.join('\n'), /not written by the operator/);
    const left = JSON.parse(readFileSync(knowledgePath(), 'utf8')).records;
    assert.ok(!left.some((r) => r.id.startsWith('agent-') && r.source.by !== 'agent'), 'no agent record turned into an operator record');
  } finally { fx.cleanup(); }
});
