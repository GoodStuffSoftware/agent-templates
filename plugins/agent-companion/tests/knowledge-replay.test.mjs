// knowledge replay (spec section G layer 4): event extraction, expected fires, miss reason classes and the gate,
// all on the synthetic transcripts in tests/fixtures/knowledge/replay/.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import { buildEvent } from '../hooks/lib/knowledge-hook.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecord } from '../hooks/lib/knowledge-store.mjs';
import { builtinRecords } from '../hooks/lib/knowledge-builtins.mjs';
import { discoverTranscripts } from '../scripts/lib/transcripts.mjs';
import { extractEvents, expectedFires, detectMisses, replay, toolRegistered, loadRegistration, MISS_REASONS } from '../scripts/lib/knowledge-replay.mjs';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'knowledge', 'replay');
const ROOT = join(FX, 'projects');
const COMPLETE = join(FX, 'fires-complete.jsonl');
const MISSING = join(FX, 'fires-missing.jsonl');
const SINCE = '3650d'; // the fixture transcripts carry fixed 2026-11 timestamps

const records = () => JSON.parse(readFileSync(join(FX, 'records.json'), 'utf8')).records.map((r) => {
  const v = validateRecord({ kind: 'rule', scope: { level: 'global' }, enforce: 'inform', status: 'active', ...r });
  assert.ok(v.ok, `${r.id}: ${(v.errors || []).join('; ')}`);
  return v.record;
});
const kn = () => ({ records: records() });
const rows = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function allEvents() {
  const found = discoverTranscripts(ROOT, { main: true, subagents: true });
  const entries = Array.isArray(found) ? found : found.files;
  const byName = {};
  for (const e of entries) byName[e.path.split(/[\\/]/).pop()] = await extractEvents(e);
  return byName;
}

test('extractEvents: main transcript gives session-start, prompt, before-tool, after-tool and spawn events', async () => {
  const ev = (await allEvents())['s1.jsonl'];
  const chans = ev.map((e) => e.channel);
  assert.deepEqual(chans.slice(0, 6), ['session-start', 'prompt', 'before-tool', 'after-tool', 'before-tool', 'spawn']);
  assert.equal(ev[1].text, 'Please remember to use bash first.');
  assert.equal(ev[2].tool, 'Bash');
  assert.match(ev[2].args.command, /taskkill/);
  assert.equal(ev[3].result, 'SUCCESS');
  assert.equal(ev[5].role, 'writer');
  assert.ok(ev.every((e) => e.sessionId === 's1' && e.agentId === ''));
});

test('extractEvents: userOwnText strips injected system-reminder text', async () => {
  const ev = (await allEvents())['s1.jsonl'];
  const last = ev.filter((e) => e.channel === 'prompt').pop();
  assert.equal(last.text.trim(), 'What is 2 plus 2?');
  assert.ok(!ev.some((e) => e.channel === 'prompt' && /hook text/.test(e.text)));
});

test('extractEvents: worker transcript has tool events with its agent id and no prompt event', async () => {
  const ev = (await allEvents())['agent-w1.jsonl'];
  assert.ok(ev.length >= 1);
  assert.ok(ev.every((e) => e.agentId === 'w1' && e.isSubagent === true && e.sessionId === 's1'));
  assert.ok(!ev.some((e) => e.channel === 'prompt'));
  assert.ok(ev.some((e) => e.channel === 'before-tool' && e.tool === 'Bash'));
});

test('extractEvents: second-session transcript', async () => {
  const ev = (await allEvents())['s2.jsonl'];
  assert.deepEqual(ev.map((e) => e.channel), ['session-start', 'prompt']);
  assert.ok(ev.every((e) => e.sessionId === 's2'));
});

test('extractEvents: sinceMs drops older events', async () => {
  const found = discoverTranscripts(ROOT, { main: true, subagents: false });
  const e = (Array.isArray(found) ? found : found.files).find((x) => x.path.endsWith('s1.jsonl'));
  const ev = await extractEvents(e, { sinceMs: Date.parse('2026-11-02T00:00:00Z') });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].text.trim(), 'What is 2 plus 2?');
});

test('expectedFires: one per (session, agent, record), main and worker kept apart', async () => {
  const ev = Object.values(await allEvents()).flat();
  const exp = expectedFires(ev, kn());
  const keys = exp.map((e) => `${e.session_id}|${e.agent_id}|${e.id}`).sort();
  assert.deepEqual(keys, ['s1||g-kill', 's1||r-remember', 's1||s-writer', 's1|w1|g-kill', 's2||r-remember'].sort());
  assert.ok(exp.every((e) => e.scope_level === 'global'));
});

const E = (o) => ({ ts: Date.parse('2026-11-01T00:10:00Z'), session_id: 's1', agent_id: '', id: 'r-remember', channel: 'prompt', tool: '', scope_level: 'global', ...o });
const row = (o) => ({ ts: '2026-11-01T00:00:00.000Z', session_id: 's1', agent_id: '', id: 'other', channel: 'prompt', ...o });

test('detectMisses: a logged fire is matched, not a miss', () => {
  const r = detectMisses([E()], [row({ id: 'r-remember' })]);
  assert.equal(r.misses.length, 0);
  assert.equal(r.matched, 1);
});

test('detectMisses: expected fires before the first log row are skipped', () => {
  const r = detectMisses([E({ ts: Date.parse('2025-01-01T00:00:00Z') })], [row()]);
  assert.equal(r.misses.length, 0);
  assert.equal(r.skipped_before_log, 1);
});

test('detectMisses: extras are logged fires nothing expected', () => {
  const r = detectMisses([], [row({ id: 'surprise' })]);
  assert.equal(r.extras.length, 1);
  assert.equal(r.extras[0].id, 'surprise');
});

test('detectMisses: each miss lands in its reason class', () => {
  const registration = { 'before-tool': [/^Edit$/], 'after-tool': [] };
  const log = [row({ session_id: 's1', agent_id: '' })];
  const cases = {
    'hook-not-registered': E({ channel: 'before-tool', tool: 'Bash', id: 'a' }),
    'stale-installed-copy': E({ session_id: 'never-logged', id: 'b' }),
    'subagent-path': E({ agent_id: 'unlogged-worker', id: 'c' }),
    'scope-filter': E({ id: 'd', scope_level: 'project' }),
    timeout: E({ id: 'e' }),
  };
  assert.deepEqual(Object.keys(cases).sort(), [...MISS_REASONS].sort());
  for (const [reason, exp] of Object.entries(cases)) {
    const r = detectMisses([exp], log, { registration });
    assert.equal(r.misses.length, 1, reason);
    assert.equal(r.misses[0].reason, reason);
    assert.equal(r.by_reason[reason], 1);
  }
});

test('toolRegistered: no matcher covers every tool, unknown registration never blames', () => {
  assert.equal(toolRegistered({ 'before-tool': [null] }, 'before-tool', 'Anything'), true);
  assert.equal(toolRegistered({ 'before-tool': [/^Bash$/] }, 'before-tool', 'Edit'), false);
  assert.equal(toolRegistered({ 'before-tool': [] }, 'before-tool', 'Bash'), false);
  assert.equal(toolRegistered(null, 'before-tool', 'Bash'), true);
});

test('loadRegistration: the shipped registry (handlers.json) gives real matchers, not the dispatcher entries of hooks.json', () => {
  const reg = loadRegistration();
  assert.ok(reg, 'the shipped registry loads');
  const rows = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'handlers.json'), 'utf8'));
  assert.equal(reg['before-tool'].length, rows.filter((r) => r.event === 'PreToolUse').length, 'one matcher per PreToolUse handler row');
  assert.equal(reg['after-tool'].length, rows.filter((r) => r.event === 'PostToolUse').length, 'one matcher per PostToolUse handler row');
  assert.ok(reg['before-tool'].some((re) => re !== null && re.test('Agent')), 'the per-handler matchers are kept');
  assert.ok(reg['before-tool'].length > 1, 'more than the single dispatcher entry of hooks.json');
});

test('loadRegistration: a file in the old hooks.json shape still reads', () => {
  const d = mkdtempSync(join(tmpdir(), 'kr-reg-'));
  try {
    const f = join(d, 'hooks.json');
    writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: [{ matcher: '^Edit$', hooks: [] }], PostToolUse: [{ hooks: [] }] } }));
    const reg = loadRegistration(f);
    assert.equal(toolRegistered(reg, 'before-tool', 'Edit'), true);
    assert.equal(toolRegistered(reg, 'before-tool', 'Bash'), false);
    assert.equal(toolRegistered(reg, 'after-tool', 'Bash'), true);
    assert.equal(loadRegistration(join(d, 'missing.json')), null);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('replay: the complete log passes the gate with zero misses', async () => {
  const r = await replay({ since: SINCE, root: ROOT, file: COMPLETE, kn: kn(), registration: null });
  assert.equal(r.files_read, 3);
  assert.equal(r.expected, 5);
  assert.equal(r.log_rows, 5);
  assert.equal(r.matched + r.skipped_before_log, 5); // the first prompt precedes the first log row by 100 ms
  assert.equal(r.skipped_before_log, 1);
  assert.equal(r.misses.length, 0);
  assert.ok(r.span_hours >= 24);
  assert.equal(r.gate.pass, true);
});

test('replay: the missing-rows log reports misses and fails the gate', async () => {
  const r = await replay({ since: SINCE, root: ROOT, file: MISSING, kn: kn(), registration: null });
  assert.equal(r.gate.pass, false);
  assert.match(r.gate.reason, /miss/);
  const missed = r.misses.map((m) => `${m.session_id}|${m.agent_id}|${m.id}`).sort();
  const logged = new Set(rows(MISSING).map((x) => `${x.session_id}|${x.agent_id}|${x.id}`));
  assert.ok(missed.length >= 1);
  assert.ok(missed.every((k) => !logged.has(k)));
  assert.ok(r.misses.every((m) => MISS_REASONS.includes(m.reason)));
});

test('replay: an absent fire log fails the gate', async () => {
  const r = await replay({ since: SINCE, root: ROOT, file: join(FX, 'does-not-exist.jsonl'), kn: kn(), registration: null });
  assert.equal(r.gate.pass, false);
  assert.match(r.gate.reason, /absent/);
});

test('replay: under 24 hours of transcripts fails the gate even with zero misses', async () => {
  const r = await replay({ since: SINCE, root: ROOT, file: COMPLETE, kn: kn(), registration: null, minHours: 48 });
  assert.equal(r.misses.length, 0);
  assert.equal(r.gate.pass, false);
  assert.match(r.gate.reason, /at least 48h/);
});

// ---- parity with the hook: replay builds its events with the hook's own builder (spec G layer 4) -----------------------------
const CWD = 'C:/work/quuxwidget-app';
const line = (o) => JSON.stringify({ timestamp: '2026-11-01T00:00:00.000Z', sessionId: 'sp', cwd: CWD, ...o });
const user = (content) => line({ type: 'user', message: { role: 'user', content } });
const agentCall = (id, prompt) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { prompt } }] } });

async function parityEvents(lines, entry) {
  const dir = mkdtempSync(join(tmpdir(), 'replay-parity-'));
  try {
    const path = join(dir, 't.jsonl');
    writeFileSync(path, lines.join('\n') + '\n');
    return await extractEvents({ path, kind: 'main', sessionId: 'sp', agentId: '', ...entry });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('replay parity: events equal the hook builder output (project is the last cwd segment, a lead spawn is not a subagent)', async () => {
  const ev = await parityEvents([user('please begin'), agentCall('a1', 'ROLE: writer\ndo it')]);
  const spawn = ev.find((e) => e.channel === 'spawn');
  const { ts, ...rest } = spawn;
  assert.deepEqual(rest, buildEvent({ session_id: 'sp', cwd: CWD }, { channel: 'spawn', text: 'ROLE: writer\ndo it', role: 'writer' }));
  assert.equal(spawn.isSubagent, false, 'a lead spawn is not a subagent call');
  assert.equal(spawn.project, 'quuxwidget-app');
  assert.ok(ev.every((e) => e.project === 'quuxwidget-app' && e.cwd === CWD));
});

test('replay parity: a worker that spawns is a subagent spawn with its own agent id', async () => {
  const ev = await parityEvents([agentCall('a1', 'ROLE: reviewer\nlook')], { kind: 'subagent', agentId: 'w9', agentType: 'writer' });
  const spawn = ev.find((e) => e.channel === 'spawn');
  assert.equal(spawn.isSubagent, true);
  assert.equal(spawn.agentId, 'w9');
  assert.ok(!ev.some((e) => e.channel === 'session-start'), 'a subagent transcript has no session start');
});

test('replay parity: session-start, event-turn and frustration events are extracted and matched; a project-scoped record fires', async () => {
  const ev = await parityEvents([
    user('a normal first prompt'),
    user('<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>'),
    user('I told you to stop doing that'),
  ]);
  assert.deepEqual(ev.map((e) => e.channel), ['session-start', 'prompt', 'event-turn', 'prompt', 'frustration']);
  const mk = (id, on, extra = {}) => validateRecord({ id, kind: 'rule', scope: { level: 'global' }, enforce: 'inform', status: 'active', text: `${id} text`, triggers: [{ on, ...extra }] }).record;
  const scoped = validateRecord({ id: 'only-here', kind: 'rule', scope: { level: 'project', projects: ['quuxwidget-*'] }, enforce: 'inform', status: 'active', text: 'scoped text', triggers: [{ on: 'prompt', match: 'normal' }] }).record;
  const exp = expectedFires(ev, { records: [mk('on-start', 'session-start'), mk('on-event', 'event-turn'), mk('on-frust', 'frustration'), scoped] });
  assert.deepEqual(exp.map((e) => e.id).sort(), ['on-event', 'on-frust', 'on-start', 'only-here']);
});

test('replay parity: an event turn carries its text, capped like the hook, so a `match` trigger shows in replay', async () => {
  const sha = 'a'.repeat(40);
  const notif = (body) => `<task-notification>\n<task-id>t1</task-id>\n${body}\n</task-notification>`;
  const ev = await parityEvents([
    user('a normal first prompt'),
    user(notif(`DONE: ok\nCLOUD-TEST: feat/x ${sha} unit`)),
    user(notif('DONE: built it')),
    user(notif('x'.repeat(25000))),
  ]);
  const turns = ev.filter((e) => e.channel === 'event-turn');
  assert.equal(turns.length, 3);
  assert.match(turns[0].text, /CLOUD-TEST: feat\/x /);
  assert.equal(turns[2].text.length, 20000, 'same cap as the live hook');
  const rec = builtinRecords().find((r) => r.id === 'cloud-test-lead-handling');
  assert.ok(rec, 'the built-in record exists');
  const exp = expectedFires(ev, { records: [rec], gateCheck: () => true });
  assert.equal(exp.length, 1, 'fires once per session; the narrowed record is on the CLOUD-TEST turn, not on a plain event turn');
  assert.equal(exp[0].id, 'cloud-test-lead-handling');
  assert.equal(expectedFires(ev.filter((e) => e !== turns[0]), { records: [rec], gateCheck: () => true }).length, 0, 'without the CLOUD-TEST turn nothing fires');
});

test('replay: the report counts events per channel so an unchecked channel is visible', async () => {
  const r = await replay({ since: SINCE, root: ROOT, file: COMPLETE, kn: kn(), registration: null });
  assert.ok(r.events_by_channel['session-start'] >= 1 && r.events_by_channel.prompt >= 1);
  assert.equal(Object.values(r.events_by_channel).reduce((a, b) => a + b, 0), r.events);
});

test('extractEvents: a scheduled-task prompt is not a prompt event; typed words beside it are', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-sched-'));
  try {
    const line = (content) => JSON.stringify({ type: 'user', timestamp: '2026-11-01T01:00:00.000Z', sessionId: 's9', message: { role: 'user', content } });
    const block = '<scheduled-task name="nightly-demo" file="demo/SKILL.md">\nremember that the report goes first\n</scheduled-task>';
    const file = join(dir, 's9.jsonl');
    writeFileSync(file, `${line(block)}\n${line(`${block}\nplease check the demo`)}\n`);
    const ev = (await extractEvents({ path: file, kind: 'main', sessionId: 's9' })).filter((e) => e.channel === 'prompt');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].text.trim(), 'please check the demo');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
