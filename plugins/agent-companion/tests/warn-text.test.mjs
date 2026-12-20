// The warn line with a hard limit (0.36.23): what to do about the hard stop, and the end row of a stopped worker (hooks/lib/hard-end.mjs).
// Library: hooks/lib/handoff-limit.mjs warnText; hooks: subagent-context.mjs (PreToolUse), runaway-check.mjs (SubagentStop). Invented names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { warnText, warnCalls } from '../hooks/lib/handoff-limit.mjs';
import { HANDOFF_FIELDS } from '../hooks/lib/subagent-context.mjs';
import { hardEndRow } from '../hooks/lib/hard-end.mjs';
import { handoffOf } from '../scripts/lib/usage/efficiency.mjs';

const words = (s) => s.split(/\s+/).filter(Boolean).length; // a path has no space, so it is one word
const PATH = '/work/demo/step-detail.md';

test('every variant with a hard limit: named points, 62 words or fewer', () => {
  const w = warnText(131000, 130000, 180000, 'writer', PATH);
  assert.equal(w, `[agent-companion] Context at 131K: about 49K left, then calls are refused. Commit and push now; write ${PATH} now with what you have and add to it from there. If about 8 more calls finish the work, finish; if not, note what is left in <task>-handoff.md now and go on. One call at a time, no whole-file prints.`);
  const ro = warnText(131000, 130000, 180000, 'readonly', PATH);
  assert.equal(ro, `[agent-companion] Context at 131K: about 49K left, then calls are refused. Write ${PATH} now with what you have and add to it from there. If about 8 more calls finish the work, finish; if not, note what is left in <task>-handoff.md now and go on. One call at a time, no whole-file prints.`);
  const roNone = warnText(131000, 130000, 180000, 'readonly', null);
  assert.match(roNone, /calls are refused\. Write your findings file now with what you have and add to it from there\. If about 8 more calls/);
  const wNone = warnText(131000, 130000, 180000, 'writer', null);
  assert.match(wNone, /calls are refused\. Commit and push now; write any file your brief names with what you have and add to it\. If about 8 more calls/);
  for (const t of [w, ro, roNone, wNone, warnText(131000, 130000, 180000)]) {
    assert.ok(words(t) <= 62, `${words(t)} words: ${t}`);
    assert.ok(!/early|hand off now|handoff now/i.test(t.replace('<task>-handoff.md', '')), 'never asks for an early handoff');
    assert.ok(t.includes('<task>-handoff.md') && t.includes('One call at a time, no whole-file prints.'));
  }
});

test('a path that is no one token (space, backtick) is not used', () => {
  assert.match(warnText(131000, 130000, 180000, 'writer', '/a b/x-detail.md'), /write any file your brief names/);
  assert.match(warnText(131000, 130000, 180000, 'writer', '/a/`x`-detail.md'), /write any file your brief names/);
});

test('room and call count at 50K, 40K, 20K and 3K left', () => {
  const cases = [[50000, '50K', 8], [40000, '40K', 8], [20000, '20K', 4], [3000, '3K', 2]];
  for (const [left, k, calls] of cases) {
    const t = warnText(150000 - left, 130000, 150000, 'writer', null);
    assert.ok(t.includes(`about ${k} left`), t);
    assert.ok(t.includes(`If about ${calls} more calls`), t);
    assert.equal(warnCalls(left), calls);
  }
  assert.equal(warnCalls(39000), 7);
  assert.equal(warnCalls(0), 2);
});

test('no hard limit: the old text, character for character', () => {
  const old = '[agent-companion] Context at 111K (handoff notice at 130K): commit and push as you go; at the notice the plugin writes the handoff record for you, so you need not keep a handoff file.';
  assert.equal(warnText(111000, 130000, 0), old);
  assert.equal(warnText(111000, 130000, 0, 'writer', PATH), old);
  assert.equal(warnText(111000, 130000, 0, 'readonly', PATH), '[agent-companion] Context at 111K (handoff notice at 130K): keep your findings so far in your detail file, so a handoff at any moment loses nothing.');
});

// ---- the real hooks ----
const SID = 'sess-warn-text';
const AGENT = 'worker-warn-text-1';
const ENV = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000' };
const turn = (id, ctx) => `${JSON.stringify({ type: 'assistant', requestId: id, message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: ctx - 1005, cache_creation_input_tokens: 1000 } } })}\n`;
const user = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t } })}\n`;
function layout(fx) {
  const proj = join(fx.dir, 'projects', 'proj-w');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(proj, `${SID}.jsonl`);
  writeFileSync(lead, '');
  return { lead, agentFile: join(sub, `agent-${AGENT}.jsonl`) };
}
const pre = (lead) => ({ hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd: 'x', permission_mode: 'default', agent_id: AGENT, agent_type: 'ac-sonnet-high', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' });
const ctxOf = (r) => String(r.json?.hookSpecificOutput?.additionalContext || '');
const hook = (lead) => runHook('hooks/subagent-context.mjs', pre(lead), { env: ENV });
const endRun = (lead) => runHook('hooks/runaway-check.mjs', { hook_event_name: 'SubagentStop', session_id: SID, transcript_path: lead, agent_id: AGENT, agent_type: 'ac-sonnet-high', last_assistant_message: 'STATUS: done' }, { env: ENV });
const rows = () => { try { return readJsonl(join(telemetryDir(), 'handoff-limit.jsonl')); } catch { return []; } };
const posix = (p) => p.replace(/\\/g, '/');

test('the real hook gives the warn notice once, naming the brief file', () => {
  const fx = makeFixture();
  const dir = posix(mkdtempSync(join(tmpdir(), 'wt-')));
  try {
    const { lead, agentFile } = layout(fx);
    const file = `${dir}/step-detail.md`;
    writeFileSync(agentFile, user(`TYPE: bounded-feature\nROLE: writer\nWrite your detail to ${file}\n`) + turn('r1', 111000));
    const first = ctxOf(hook(lead));
    assert.ok(first.startsWith('[agent-companion] Context at 111K: about 39K left, then calls are refused. Commit and push now; write '), first);
    assert.ok(first.includes(` ${file} now with what you have`), first);
    assert.ok(first.includes('If about 7 more calls'), first);
    assert.equal(hook(lead).stdout.trim(), '', 'once');
    assert.equal(rows().filter((r) => r.action === 'warn').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); fx.cleanup(); }
});

test('a brief that names no single file: the notice still comes, without a path', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('TYPE: bounded-feature\nROLE: writer\nDo the work.\n') + turn('r1', 111000));
    const t = ctxOf(hook(lead));
    assert.match(t, /Commit and push now; write any file your brief names with what you have and add to it\./);
  } finally { fx.cleanup(); }
});

// ---- the end row ----
function stopped(fx, brief) { // a worker past the hard limit that was refused once, then ends
  const { lead, agentFile } = layout(fx);
  writeFileSync(agentFile, user(brief) + turn('r1', 151000));
  assert.equal(hook(lead).json?.hookSpecificOutput?.permissionDecision, 'deny');
  return lead;
}
const endRows = () => rows().filter((r) => r.action === 'end');

test('end row: present, missing, unknown, once, no path or brief in it', () => {
  for (const [name, mk, brief] of [
    ['present', (f) => writeFileSync(f, 'x'), (f) => `ROLE: writer\nWrite your detail to ${f}\n`],
    ['missing', () => {}, (f) => `ROLE: writer\nWrite your detail to ${f}\n`],
    ['unknown', () => {}, () => 'ROLE: writer\nJust do the work.\n'],
  ]) {
    const fx = makeFixture();
    const dir = posix(mkdtempSync(join(tmpdir(), 'wt-')));
    try {
      const file = `${dir}/step-detail.md`;
      mk(file);
      const lead = stopped(fx, brief(file));
      endRun(lead);
      endRun(lead);
      const e = endRows();
      assert.equal(e.length, 1, `${name}: once`);
      assert.equal(e[0].deliverable, name);
      assert.equal(e[0].limit, 'hard');
      assert.equal(e[0].agent_id, AGENT);
      assert.equal(e[0].agent_type, 'ac-sonnet-high');
      assert.equal(e[0].limit_tokens, 150000);
      assert.ok(!JSON.stringify(e[0]).includes('step-detail') && !JSON.stringify(e[0]).includes('Just do the work'), 'no path, no brief');
    } finally { rmSync(dir, { recursive: true, force: true }); fx.cleanup(); }
  }
});

test('end row: none for a worker that was never stopped', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('ROLE: writer\nWork.\n') + turn('r1', 100000));
    endRun(lead);
    assert.equal(endRows().length, 0);
  } finally { fx.cleanup(); }
});

test('hardEndRow never throws and gives null with no agent', () => {
  assert.equal(hardEndRow(null, {}, '', 150000), null);
  assert.equal(hardEndRow({}, {}, '', 150000), null);
});

test('hardEndRow with stopped: the caller has read the log, so it is not read again', () => {
  const p = { agent_id: 'no-such-worker', session_id: 's1', agent_type: 'ac-sonnet-high' };
  const dir = join(tmpdir(), 'ac-no-such-log-dir');
  assert.equal(hardEndRow(p, {}, '', 150000, { dir }), null, 'no deny row on disk: not stopped');
  const row = hardEndRow(p, { ctx: 152000 }, '', 150000, { dir, stopped: true });
  assert.equal(row.limit, 'hard');
  assert.equal(row.action, 'end');
  assert.equal(row.deliverable, 'unknown');
});

test('readers: an end row is no deny, notice or new limit crossing', () => {
  const at = '2026-12-20T10:00:00.000Z';
  const T = Date.parse(at);
  const rowsIn = [
    { at, agent_id: 'a1', limit: 'hard', action: 'deny', tokens: 150000, limit_tokens: 150000 },
    { at, agent_id: 'a1', limit: 'hard', action: 'end', tokens: 152000, limit_tokens: 150000, deliverable: 'missing' },
  ];
  const h = handoffOf({ rows: rowsIn, fromMs: T - 1000, toMs: T + 1000 });
  assert.equal(h.hardDenies, 1);
  assert.equal(h.softNotices, 0);
  assert.equal(h.endBlocks, 0);
  assert.equal(h.overLimit, 0, 'the end row adds no worker over the limit');
});
