// scripts/dispatch-replay.mjs: payload extraction from a fake transcript (no dispatcher is run, no real transcript is read).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractCalls, buildPayloads, subagentIdOf, listTranscripts, sampleCalls, parseArgs, PRIORITY_TOOLS } from '../scripts/dispatch-replay.mjs';

const line = (o) => JSON.stringify(o);
const use = (id, name, input, extra = {}) => line({ type: 'assistant', sessionId: 'sess-1', cwd: '/work/proj', timestamp: '2026-12-01T10:00:00Z', ...extra, message: { content: [{ type: 'tool_use', id, name, input }] } });
const res = (id, content, extra = {}, block = {}) => line({ type: 'user', sessionId: 'sess-1', cwd: '/work/proj', ...extra, message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...block }] } });

test('extractCalls: tool_use gives name, input, id; the file lines give session and cwd; tool_result gives the response', () => {
  const calls = extractCalls([
    'not json', line({ type: 'queue-operation' }),
    use('t1', 'Bash', { command: 'ls' }), res('t1', 'plain text', { toolUseResult: { stdout: 'a\n', stderr: '' } }),
    use('t2', 'Read', { file_path: '/x' }), res('t2', 'file body'),
    use('t3', 'Edit', { file_path: '/y' }), res('t3', 'boom', {}, { is_error: true }),
    use('t4', 'Write', { file_path: '/z' }),
  ]);
  assert.equal(calls.length, 4);
  const [a, b, c, d] = calls;
  assert.deepEqual([a.tool_name, a.tool_input, a.tool_use_id, a.session_id, a.cwd], ['Bash', { command: 'ls' }, 't1', 'sess-1', '/work/proj']);
  assert.deepEqual(a.result, { response: { stdout: 'a\n', stderr: '' }, isError: false });
  assert.equal(b.result.response, 'file body');
  assert.equal(c.result.isError, true);
  assert.equal(d.result, undefined);
});

test('buildPayloads: PreToolUse always, PostToolUse with tool_response only for a successful call', () => {
  const [ok, failed, open] = extractCalls([
    use('t1', 'Bash', { command: 'ls' }), res('t1', 'x', { toolUseResult: { stdout: 'o' } }),
    use('t3', 'Edit', { file_path: '/y' }), res('t3', 'e', {}, { is_error: true }),
    use('t4', 'Write', {}),
  ]);
  const p = buildPayloads(ok, '/t/main.jsonl');
  assert.deepEqual(p.map((x) => x.event), ['PreToolUse', 'PostToolUse']);
  assert.deepEqual(p[0].payload, { session_id: 'sess-1', transcript_path: '/t/main.jsonl', cwd: '/work/proj', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' });
  assert.deepEqual(p[1].payload.tool_response, { stdout: 'o' });
  assert.equal(p[1].payload.hook_event_name, 'PostToolUse');
  assert.equal('agent_id' in p[0].payload, false);
  assert.deepEqual(buildPayloads(failed, '/t/main.jsonl').map((x) => x.event), ['PreToolUse'], 'failed call: no PostToolUse');
  assert.deepEqual(buildPayloads(open, '/t/main.jsonl').map((x) => x.event), ['PreToolUse'], 'no result: no PostToolUse');
});

test('subagent file: agent_id comes from the line, or from the file name', () => {
  assert.equal(subagentIdOf('C:\\p\\proj\\sess\\subagents\\agent-abc123.jsonl'), 'abc123');
  assert.equal(subagentIdOf('/p/proj/sess.jsonl'), undefined);
  const fromLine = extractCalls([use('s1', 'Agent', { prompt: 'x' }, { agentId: 'fromline' }), res('s1', 'ok')], { agentId: 'fromfile' });
  assert.equal(buildPayloads(fromLine[0], '/t/agent-fromfile.jsonl')[0].payload.agent_id, 'fromline');
  const fromFile = extractCalls([use('s2', 'Read', { file_path: '/q' }), res('s2', 'ok', { toolUseResult: 'r' })], { agentId: 'fromfile' });
  const pl = buildPayloads(fromFile[0], '/t/agent-fromfile.jsonl');
  assert.equal(pl[0].payload.agent_id, 'fromfile');
  assert.equal(pl[1].payload.agent_id, 'fromfile');
  assert.equal(pl[1].payload.tool_response, 'r');
});

test('sampleCalls: stratified by tool, seeded, --since honoured; listTranscripts finds main and subagent files', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-replay-')));
  try {
    mkdirSync(join(root, 'proj', 'sess', 'subagents'), { recursive: true });
    mkdirSync(join(root, 'proj', 'sess', 'tool-results'), { recursive: true });
    const many = [];
    for (let i = 0; i < 30; i += 1) many.push(use(`b${i}`, 'Bash', { command: `echo ${i}` }), res(`b${i}`, 'ok'));
    many.push(use('old1', 'Bash', { command: 'old' }, { timestamp: '2020-01-01T00:00:00Z' }));
    for (const t of PRIORITY_TOOLS.filter((x) => x !== 'Bash')) many.push(use(`u-${t}`, t, { x: 1 }), res(`u-${t}`, 'ok'));
    writeFileSync(join(root, 'proj', 'sess.jsonl'), many.join('\n'));
    writeFileSync(join(root, 'proj', 'sess', 'subagents', 'agent-zz9.jsonl'), [use('z1', 'Read', { file_path: '/a' }, { agentId: 'zz9' }), res('z1', 'ok', { agentId: 'zz9' })].join('\n'));
    writeFileSync(join(root, 'proj', 'sess', 'tool-results', 'skip.jsonl'), use('no', 'Bash', {}));
    const files = listTranscripts(root, 0);
    assert.equal(files.length, 2);
    const a = await sampleCalls({ files, count: 7, seed: 's1' });
    const b = await sampleCalls({ files, count: 7, seed: 's1' });
    assert.deepEqual(a.map((x) => x.call.tool_use_id), b.map((x) => x.call.tool_use_id), 'same seed, same sample');
    assert.equal(a.length, 7);
    assert.equal(new Set(a.map((x) => x.call.tool_name)).size, 7, 'one of each guarded tool, not 7 Bash calls');
    assert.ok(a.some((x) => x.call.agent_id === 'zz9' || x.call.tool_name !== 'Read'));
    const since = await sampleCalls({ files, count: 100, seed: 's1', sinceMs: Date.parse('2026-01-01') });
    assert.ok(!since.some((x) => x.call.tool_use_id === 'old1'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('parseArgs: defaults and validation', () => {
  const d = parseArgs([]);
  assert.equal(d.count, 50); assert.equal(d.mode, 'both');
  assert.equal(parseArgs(['--count', '5', '--mode', 'threads', '--seed', 'x']).mode, 'threads');
  assert.throws(() => parseArgs(['--mode', 'x']));
  assert.throws(() => parseArgs(['--count', '0']));
  assert.throws(() => parseArgs(['--nope']));
});

// ---- 0.36.21: no size limit; a file that cannot be read is counted ----
test('sampleCalls reads a transcript with a line longer than one read chunk and a multi-byte call; an unreadable file is counted, not skipped silently', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-replay-')));
  try {
    const cmd = `echo ${'é中'.repeat(40)} \u{1F600}`;
    const text = [line({ type: 'user', sessionId: 'sess-1', cwd: '/work/proj', message: { content: 'x'.repeat(1.5 * (1 << 20)) } }), // longer than the 1 MiB chunk
      use('c1', 'Bash', { command: cmd }), res('c1', 'ok')].join('\n');
    writeFileSync(join(root, 'big.jsonl'), text);
    mkdirSync(join(root, 'bad.jsonl')); // a "transcript" that cannot be read as a file
    const files = listTranscripts(root, 0); // listTranscripts only takes regular files, so give the unreadable one by hand
    const stats = { unreadable: 0 };
    const got = await sampleCalls({ files: [...files, join(root, 'bad.jsonl')], count: 5, seed: 's', stats });
    assert.equal(got.length, 1);
    assert.equal(got[0].call.tool_input.command, cmd);
    assert.equal(stats.unreadable, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
