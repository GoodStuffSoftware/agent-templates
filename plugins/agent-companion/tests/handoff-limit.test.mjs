// Worker handoff limits (0.31.60): hooks/subagent-context.mjs (PreToolUse, inside a subagent) tells a worker at the soft limit
// (110K) and again every +15K, and past the hard limit (150K) denies every call except the handoff itself; hooks/runaway-check.mjs
// (SubagentStop) tells the lead to continue a "DONE: partial, handoff at <path>" worker with a fresh one and asks a worker that
// ends past the soft limit with no handoff to write one, once. Library: hooks/lib/handoff-limit.mjs. Fixture transcripts, invented names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { tempRepo } from './git-repo.mjs';
import { telemetryDir, stateDir } from '../hooks/lib/context.mjs';
import { denyText, gitOnly, gitCheck, refusal, isHandoffPath, handoffReturnPath, finalIsComplete, handoffFileWritten, limitRowFor, nearLimit } from '../hooks/lib/handoff-limit.mjs';

const SID = 'sess-handoff';
const AGENT = 'worker-handoff-test-1';
const ON = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_REPEAT_TOKENS: '15000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '110000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS: '110000' }; // the high-rung line pinned to 110K: the older tests use ac-sonnet-high with one line
// The shipped 0.31.65 defaults (warn 110K; handoff 110K lower rungs, 130K higher rungs; hard 150K): the options unset.
const DEFAULTS = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000' };

const REPO = tempRepo(); // the worker's own tree

const turn = (id, ctx) => `${JSON.stringify({
  type: 'assistant', requestId: id,
  message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: ctx - 1005, cache_creation_input_tokens: 1000 } },
})}\n`;
const user = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t } })}\n`;
const toolCall = (name, file, id = 'toolu_w1', ctx = 120000) => `${JSON.stringify({ type: 'assistant', requestId: `r_${id}`, message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, cache_read_input_tokens: ctx - 1000, cache_creation_input_tokens: 1000 }, content: [{ type: 'tool_use', id, name, input: { file_path: file, content: 'x' } }] } })}\n`;
const toolResult = (id, isError = false, text = 'File has not been read yet') => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? text : 'ok' }] } })}\n`;
const bashCall = (command, id = 'toolu_b1') => `${JSON.stringify({ type: 'assistant', requestId: `r_${id}`, message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, cache_read_input_tokens: 119000, cache_creation_input_tokens: 1000 }, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })}\n`;
const writeCall = (file) => toolCall('Write', file) + toolResult('toolu_w1');

function layout(fx) {
  const proj = join(fx.dir, 'projects', 'proj-h');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(proj, `${SID}.jsonl`);
  writeFileSync(lead, '');
  return { lead, agentFile: join(sub, `agent-${AGENT}.jsonl`) };
}

const pre = (lead, tool = 'Bash', input = { command: 'ls' }, extra = {}) => ({
  hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd: REPO, permission_mode: 'default',
  agent_id: AGENT, agent_type: 'ac-sonnet-high', tool_name: tool, tool_input: input, tool_use_id: 'toolu_1', ...extra,
});
const run = (lead, tool, input, env = ON, extra = {}) => runHook('hooks/subagent-context.mjs', pre(lead, tool, input, extra), { env });
const text = (r) => String(r.json?.hookSpecificOutput?.additionalContext || '').replace(/ Top line: transcript: .*$/m, ''); // 0.31.66 sentence, pinned in subagent-context.test.mjs
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const rows = () => readJsonl(join(telemetryDir(), 'handoff-limit.jsonl'));
const endRun = (lead, msg, extra = {}) => runHook('hooks/runaway-check.mjs', {
  hook_event_name: 'SubagentStop', session_id: SID, transcript_path: lead, agent_id: AGENT, agent_type: 'ac-sonnet-high', last_assistant_message: msg, ...extra,
}, { env: ON });

test('below the soft limit: nothing happens, nothing is logged', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 60000) + turn('r2', 109000));
    const r = run(lead);
    assert.equal(r.stdout.trim(), '');
    assert.equal(existsSync(join(telemetryDir(), 'handoff-limit.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('crossing the soft limit: one notice naming both limits, then none until +15K, then one more', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 118000));
    const first = run(lead);
    assert.equal(text(first), '[agent-companion] Context at 118K, limit 150K: finish the current step, commit and push WIP, write <task>-handoff.md (done, remaining, files, branch and sha, next step; under 4,000 chars, no pasted code), end with "DONE: partial, handoff at <path>".');
    assert.deepEqual(Object.keys(first.json), ['hookSpecificOutput'], 'advice only below the hard limit');
    writeFileSync(agentFile, user('go') + turn('r1', 118000) + turn('r2', 130000));
    assert.equal(run(lead).stdout.trim(), '', 'under +15K: silent');
    writeFileSync(agentFile, user('go') + turn('r1', 118000) + turn('r2', 134000));
    assert.match(text(run(lead)), /^\[agent-companion\] Context at 134K, limit 150K: finish the current step/);
    assert.equal(run(lead).stdout.trim(), '', 'the same level again: silent');
    const r = rows();
    assert.deepEqual(r.map((x) => [x.limit, x.action, x.tokens]), [['soft', 'notice', 118000], ['soft', 'repeat', 134000]]);
    assert.equal(r[0].agent_id, AGENT);
    assert.equal(r[0].agent_type, 'ac-sonnet-high');
    assert.equal(r[0].session_id, SID);
    assert.ok(Date.parse(r[0].at) > 0);
  } finally { fx.cleanup(); }
});

test('above the hard limit: only the handoff goes through; everything else, an Agent spawn included, is denied with the handoff steps', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 155000));
    const no = [
      ['Bash', { command: 'ls' }], ['Bash', { command: 'npm test' }], ['Write', { file_path: 'C:/work/src/app.js' }], ['Edit', { file_path: '/work/src/app.js' }],
      ['Read', { file_path: '/work/src/app.js' }], ['Agent', { description: 'x', prompt: 'y' }], ['Grep', { pattern: 'x' }], ['SendMessage', { to: 'main', message: 'x' }],
      ['Bash', { command: 'git log | head' }], ['Bash', { command: 'git status && rm -rf build' }], ['Bash', { command: 'git commit -m "$(rm x)"' }],
      ['Bash', { command: 'git status > out.txt' }], ['Bash', { command: 'git checkout main' }], ['Bash', { command: 'git -c core.hooksPath=x commit -m a' }],
      ['Write', { file_path: '/work/src/handoff.ts' }], ['Edit', { file_path: '/work/hooks/lib/handoff-limit.mjs' }], ['Read', { file_path: '/work/notes-handoff.txt' }],
      ['Bash', { command: 'git push --force origin main' }],
    ];
    for (const [tool, input] of no) {
      const r = run(lead, tool, input);
      assert.equal(denied(r), true, `${tool} ${JSON.stringify(input)}`);
    }
    const msg = reason(run(lead, 'Agent', { description: 'x', prompt: 'y' }));
    assert.match(msg, /Context at 155K is past the hard limit of 150K/);
    assert.match(msg, /commit and push any work in progress to your branch/);
    assert.match(msg, /<task>-handoff\.md next to your detail file \(done, remaining, files touched, branch and sha, the exact next step/);
    assert.match(msg, /"DONE: partial, handoff at <path>"/);
    assert.doesNotMatch(msg, /\b(stop|halt)\b/i, 'it asks for a handoff, never a stop');
    const yes = [
      ['Write', { file_path: 'C:/work/docs/task-handoff.md', content: 'x' }], ['Edit', { file_path: '/work/task-handoff.md' }], ['Write', { file_path: 'C:\\work\\HANDOFF-notes.md' }],
      ['Read', { file_path: '/work/task-handoff.md' }],
      ['Bash', { command: 'git add -A' }], ['Bash', { command: 'git commit -m "wip: a; b && c"' }], ['Bash', { command: 'git push origin feat/x' }],
      ['Bash', { command: 'git status' }], ['Bash', { command: 'git diff --stat' }], ['Bash', { command: 'git log --oneline -3' }],
      ['Bash', { command: 'git add -A && git commit -m "wip" && git push' }], ['Bash', { command: `cd "${REPO}" && git status` }], ['PowerShell', { command: 'git push' }],
      ['Bash', { command: 'git commit -m "$(cat <<\'EOF\'\nwip: a message\n\nsecond paragraph\nEOF\n)"' }],
    ];
    for (const [tool, input] of yes) {
      const r = run(lead, tool, input);
      assert.equal(denied(r), false, `${tool} ${JSON.stringify(input)}`);
    }
    const d = rows().filter((x) => x.action === 'deny');
    assert.equal(d.length, no.length + 1, 'every deny is one row');
    const refusals = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.deepEqual([...new Set(refusals.map((x) => `${x.guard} ${x.rule}`))], ['handoff-hard-limit context-limit']);
    assert.deepEqual([d[0].limit, d[0].tokens, d[0].tool, d[0].agent_id], ['hard', 155000, 'Bash', AGENT]);
  } finally { fx.cleanup(); }
});

test('a read-only worker past the hard limit is denied the same way, with the findings wording', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('TYPE: code-review\nROLE: reviewer\nreview it') + turn('r1', 155000));
    const m = reason(run(lead, 'Bash', { command: 'ls' }));
    assert.match(m, /handoff/);
    assert.doesNotMatch(m, /commit and push/);
    assert.match(m, /"DONE: partial, handoff at <path>"/);
  } finally { fx.cleanup(); }
});

test('a main-session tool call is never affected, whatever the context', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 200000));
    writeFileSync(lead, user('go') + turn('m1', 200000));
    const p = pre(lead);
    delete p.agent_id; delete p.agent_type;
    const r = runHook('hooks/subagent-context.mjs', p, { env: ON });
    assert.equal(r.stdout.trim(), '');
    assert.equal(existsSync(join(telemetryDir(), 'handoff-limit.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('a missing, empty or garbled transcript is a no-op', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    assert.equal(run(lead).stdout.trim(), '', 'no transcript file');
    writeFileSync(agentFile, '');
    assert.equal(run(lead).stdout.trim(), '', 'empty');
    writeFileSync(agentFile, '{"type":"assistant","message":{"usage":{"input_tokens":"x"\n\u0000\u0000not json at all\n{"type":"assistant"}\n');
    assert.equal(run(lead, 'Write', { file_path: 'a.js' }).stdout.trim(), '', 'garbled');
    assert.equal(run(lead, 'Bash', { command: 'ls' }, ON, { transcript_path: join(fx.dir, 'nope.jsonl') }).stdout.trim(), '', 'a transcript path that does not exist');
    assert.equal(existsSync(join(telemetryDir(), 'handoff-limit.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('the switch off: no notice, no repeat, no deny, no log', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const off = { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_LIMITS: 'false' };
    writeFileSync(agentFile, user('go') + turn('r1', 118000));
    assert.equal(run(lead, 'Bash', { command: 'ls' }, off).stdout.trim(), '');
    writeFileSync(agentFile, user('go') + turn('r1', 118000) + turn('r2', 170000));
    assert.equal(run(lead, 'Bash', { command: 'ls' }, off).stdout.trim(), '');
    assert.equal(existsSync(join(telemetryDir(), 'handoff-limit.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('an exempt agent type (bare or prefixed) is a no-op; another type is not', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 170000));
    for (const [list, type] of [['ac-sonnet-high', 'ac-sonnet-high'], ['ac-sonnet-high', 'agent-companion:ac-sonnet-high'], ['Other-Type, AC-Sonnet-High', 'ac-sonnet-high'], ['agent-companion:ac-sonnet-high', 'agent-companion:ac-sonnet-high']]) {
      const r = run(lead, 'Bash', { command: 'ls' }, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_EXEMPT_TYPES: list }, { agent_type: type });
      assert.equal(r.stdout.trim(), '', `${list} / ${type}`);
    }
    assert.equal(existsSync(join(telemetryDir(), 'handoff-limit.jsonl')), false);
    const r = run(lead, 'Bash', { command: 'ls' }, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_EXEMPT_TYPES: 'ac-haiku' });
    assert.equal(denied(r), true, 'a type not on the list is still held to the limit');
  } finally { fx.cleanup(); }
});

test('explicit values are honoured: soft 0 gives no notice, hard 0 gives no deny, a custom hard line moves the deny', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 130000));
    assert.equal(run(lead, 'Bash', { command: 'ls' }, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '0' }).stdout.trim(), '', 'soft 0: no notice');
    assert.equal(denied(run(lead, 'Bash', { command: 'ls' }, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '0', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '120000' })), true, 'a custom hard line');
    writeFileSync(agentFile, user('go') + turn('r1', 130000) + turn('r2', 190000));
    assert.equal(run(lead, 'Bash', { command: 'ls' }, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '0' }).json.hookSpecificOutput.permissionDecision, undefined, 'hard 0: no deny');
  } finally { fx.cleanup(); }
});

test('the step-150 marker no longer says nothing will interrupt the run while the hard limit governs the worker', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('TYPE: bounded-feature\nbuild it'));
    const seed = () => { mkdirSync(join(stateDir(), 'long-runs'), { recursive: true }); writeFileSync(join(stateDir(), 'long-runs', `${AGENT}.cnt`), '.'.repeat(149)); };
    const base = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '0', CLAUDE_PLUGIN_OPTION_SUBAGENT_CEILING_TOKENS: '0' };
    seed();
    assert.equal(text(run(lead, 'Bash', { command: 'ls' }, { ...base, CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000' })), '', 'handoff governs: no marker');
    // the crossing is still logged for the lead
    assert.equal(readJsonl(join(stateDir(), 'long-runs.jsonl')).length, 1);
    // hard limit off: the marker is the 0.31.58 text
    const fx2 = makeFixture();
    try {
      const l2 = layout(fx2);
      writeFileSync(l2.agentFile, user('TYPE: bounded-feature\nbuild it'));
      mkdirSync(join(stateDir(), 'long-runs'), { recursive: true }); writeFileSync(join(stateDir(), 'long-runs', `${AGENT}.cnt`), '.'.repeat(149));
      assert.match(text(run(l2.lead, 'Bash', { command: 'ls' }, base)), /nothing will interrupt your run/);
    } finally { fx2.cleanup(); }
  } finally { fx.cleanup(); }
});

// --- the lead side -------------------------------------------------------------------------------------
test('a worker that ends "DONE: partial, handoff at <path>": the lead is told once to spawn a fresh worker of the same type and model with that file', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 100000));
    const hf = join(fx.dir, 'task-handoff.md').replace(/\\/g, '/');
    writeFileSync(hf, '# handoff\n');
    const msg = `STATUS: partial\nDONE: partial, handoff at ${hf}`;
    assert.equal(endRun(lead, msg).stdout.trim(), '', 'the worker is not blocked');
    const drain = (e = {}) => runHook('hooks/runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: lead, prompt: 'go', ...e }, { env: ON });
    const t = text(drain());
    assert.ok(t.includes(`handed off: "DONE: partial, handoff at ${hf}"`), t);
    assert.match(t, /Spawn a fresh worker of the same agent type \(ac-sonnet-high\) and model \(claude-sonnet-5-5\) right away, with that file as its brief/);
    assert.match(t, /A new spawn, not a resume/);
    endRun(lead, msg);
    assert.equal(drain().stdout.trim(), '', 'once per worker');
    assert.deepEqual(rows().map((x) => x.action), ['return'], 'one return row per continuation told to the lead');
    assert.equal(rows()[0].agent_id, AGENT);
    // the same text reaches the lead right after a foreground Agent call
    const fx2 = makeFixture();
    try {
      const l2 = layout(fx2);
      writeFileSync(l2.agentFile, user('go') + turn('r1', 100000));
      endRun(l2.lead, msg);
      const post = runHook('hooks/runaway-notice.mjs', { hook_event_name: 'PostToolUse', session_id: SID, transcript_path: l2.lead, tool_name: 'Agent', tool_input: {}, tool_response: {} }, { env: ON });
      assert.match(text(post), /Spawn a fresh worker of the same agent type/);
    } finally { fx2.cleanup(); }
  } finally { fx.cleanup(); }
});

test('SubagentStop: past the soft limit with no completed STATUS and no handoff, the worker is asked ONCE to write the handoff', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 120000));
    const b = endRun(lead, 'STATUS: partial\nI got most of it done.');
    assert.equal(b.json.decision, 'block');
    assert.match(b.json.reason, /write a handoff file <task>-handoff\.md next to your detail file/);
    assert.match(b.json.reason, /"DONE: partial, handoff at <path>"/);
    assert.doesNotMatch(b.json.reason, /\b(stop|halt)\b/i);
    assert.deepEqual(rows().map((x) => x.action), ['end-block']);
    const again = endRun(lead, 'STATUS: partial\nStill no file.');
    assert.equal(again.stdout.trim(), '', 'never a second block: it cannot loop');
  } finally { fx.cleanup(); }
});

test('SubagentStop: no block for a finished run, a handoff return, a handoff file already written, a worker under the soft limit, or the switch off', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const big = user('go') + turn('r1', 120000);
    writeFileSync(join(fx.dir, 't-handoff.md'), '# handoff\n');
    const cases = [
      ['STATUS: done', big, ON],
      ['Finished.\nDONE: all green', big, ON],
      [`STATUS: partial\nDONE: partial, handoff at ${join(fx.dir, 't-handoff.md').replace(/\\/g, '/')}`, big, ON],
      ['STATUS: partial', big + writeCall('/w/task-handoff.md'), ON],
      ['STATUS: partial', user('go') + turn('r1', 90000), ON],
      ['STATUS: partial', big, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_LIMITS: 'false' }],
      ['STATUS: partial', big, { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_HANDOFF_EXEMPT_TYPES: 'ac-sonnet-high' }],
    ];
    for (const [msg, body, env] of cases) {
      writeFileSync(agentFile, body);
      const r = runHook('hooks/runaway-check.mjs', { hook_event_name: 'SubagentStop', session_id: SID, transcript_path: lead, agent_id: AGENT, agent_type: 'ac-sonnet-high', last_assistant_message: msg }, { env });
      assert.equal(r.stdout.trim(), '', msg);
    }
  } finally { fx.cleanup(); }
});

// --- the helpers -----------------------------------------------------------------------------------------
test('unit: gitOnly, isHandoffPath, handoffReturnPath, finalIsComplete', () => {
  for (const c of ['git add .', 'git commit -m "x"', 'git push -u origin b', 'git status', 'git diff HEAD~1', 'git log -5', `git -C "${REPO}" status`, 'git --no-pager log', `cd "${REPO}"; git add -A; git commit -m "x"`]) assert.equal(gitOnly(c, REPO), true, c);
  for (const c of ['', 'git', 'git reset --hard', 'git stash', 'git fetch', 'git rebase main', 'git status | cat', 'git status &', 'git status 2>&1', 'echo $(git status)', 'git commit -m `x`', 'FOO=1 git status', 'git commit -m "unterminated', 'rm -rf x', 'git status; curl x']) assert.equal(gitOnly(c, REPO), false, c);
  assert.equal(isHandoffPath('/a/b/task-handoff.md'), true);
  assert.equal(isHandoffPath('C:\\a\\HANDOFF.md'), true);
  assert.equal(isHandoffPath('/a/handoff/app.js'), false, 'the file name counts, not the folder');
  assert.equal(isHandoffPath(undefined), false);
  const d = mkdtempSync(join(tmpdir(), 'hrp-'));
  try {
    const f = join(d, 'a-handoff.md').replace(/\\/g, '/');
    writeFileSync(f, '# handoff\n');
    assert.equal(handoffReturnPath(`x\nDONE: partial, handoff at ${f}\n`), f, 'a real last line with an existing file');
    assert.equal(handoffReturnPath('x\nDONE: partial, handoff at a-handoff.md', d), 'a-handoff.md', 'relative path resolves against cwd');
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${join(d, 'gone-handoff.md').replace(/\\/g, '/')}`), null, 'a file that is not there');
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${f}\nand then some more text`), f, '0.31.66: the line may be anywhere in the final message');
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${f}\nKnowledge check: none needed\n`), f, 'followed by a trailing line');
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${join(d, 'gone-handoff.md').replace(/\\/g, '/')}\nmore`), null, 'anywhere, but the file must exist');
    assert.equal(handoffReturnPath('Rule: "DONE: partial, handoff at <path>" gets a fresh same-rung continuation, not a resume'), null, 'the injected rule text, mid-message');
    assert.equal(handoffReturnPath('x\nRule: "DONE: partial, handoff at <path>" gets a fresh same-rung continuation, not a resume'), null, 'the rule text as the last line');
  } finally { rmSync(d, { recursive: true, force: true }); }
  assert.equal(handoffReturnPath('DONE: partial, handoff at <path>'), null);
  assert.equal(handoffReturnPath('DONE: all good'), null);
  assert.equal(finalIsComplete('STATUS: done'), true);
  assert.equal(finalIsComplete('DONE: shipped'), true);
  assert.equal(finalIsComplete('DONE: partial, handoff at x'), false);
  assert.equal(finalIsComplete('STATUS: partial'), false);
  assert.equal(finalIsComplete('STATUS: blocked'), false);
});

// --- review fixes (0.31.60): the allowlist is default-deny ---------------------------------------------------
const heredoc = (pre, delim, body, tail = ')"') => `${pre}"$(cat <<${delim}\n${body}\n${delim.replace(/['"]/g, '')}\n${tail}`;

test('gitCheck: the three commit-message shapes pass, every heredoc escape is refused', () => {
  // (a) quoted literals; (b) quoted-delimiter heredoc anchored at the end; (c) -F with a handoff .md
  for (const c of [
    "git commit -m 'wip: a; b && c'", 'git commit -m "wip: a; b"', "git commit -a -m 'x' -m 'second paragraph'",
    heredoc('git commit -m ', "'EOF'", 'wip\n\nsecond paragraph with `ticks` and $(not run) and a "quote"'),
    heredoc('git add -A && git commit -m ', '"MSG"', 'wip'),
    'git commit -F docs/task-handoff.md', 'git commit -F C:/w/HANDOFF-notes.md',
  ]) assert.equal(gitCheck(c), null, c);
  const bad = [
    // the review's three escapes
    "git commit -m \"$(cat <<'EOF' ; touch /tmp/pwn\nmsg\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\ntouch /tmp/pwn\nEOF\n)\"",
    'git commit -m "$(cat <<EOF\n$(touch /tmp/pwn)\nEOF\n)"',
    'git commit -m "$(cat <<EOF\n`touch /tmp/pwn`\nEOF\n)"',
    // more shapes: text after the closing line, a second command after it, other substitution, heredoc not after -m
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\n)\"\ntouch /tmp/pwn",
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\n)\" && touch /tmp/pwn",
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\n) ; touch x\"",
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\n)",
    "git commit -m \"$(touch x <<'EOF'\nhi\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nhi\nEOF\n touch x\n)\"",
    "git log \"$(cat <<'EOF'\n--output=/tmp/x\nEOF\n)\"",
    "git commit -F \"$(cat <<'EOF'\nx\nEOF\n)\"",
    "git commit -m \"$(cat <<-'EOF'\nhi\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\n$(touch x)\nEOF\n)\" -m \"$(id)\"",
    // commit message shapes
    'git commit -m wip', 'git commit -m "a $HOME"', 'git commit -m "a `x`"', 'git commit -m "a \\" b"', 'git commit -m "$(date)"', "git commit -m $'x'",
    'git commit', 'git commit -F notes.txt', 'git commit -F src/handoff.ts', 'git commit -F -', 'git commit -F /dev/stdin -m x', 'git commit --amend -m x', 'git commit -m x --no-verify',
    'git commit -m x path/file.js',
  ];
  for (const c of bad) assert.notEqual(gitCheck(c), null, JSON.stringify(c));
});

test('gitCheck: git options are default-deny per verb', () => {
  const ok = [
    'git add a.js b.js', 'git add -A', 'git add --all', 'git add -u', 'git add .', 'git add -- a.js',
    'git commit -a -m "x"', 'git push', 'git push -u origin feat/x', 'git push --set-upstream origin HEAD', 'git push origin HEAD:feat/x', 'git push origin',
    'git status -s', 'git status --short -b', 'git status --branch --porcelain', 'git diff', 'git diff --stat --cached', 'git diff --staged --name-only', 'git diff --name-status HEAD~1 -- src/a.js',
    'git diff main..HEAD', 'git log --oneline -n 5', 'git log -5', 'git log --stat main..HEAD', `git -C "${REPO}" log --oneline`, 'git --no-pager diff HEAD',
  ];
  for (const c of ok) assert.equal(gitCheck(c, 'bash', REPO), null, c);
  assert.match(String(gitCheck('git push origin main', 'bash', REPO)), /git push to main is not allowed/);
  const bad = [
    'git push --force origin main', 'git push -f', 'git push --force-with-lease', 'git push --force-if-includes', 'git push --forc origin main', 'git push origin +main', 'git push origin +HEAD:main',
    'git push origin :feat/x', 'git push --delete origin feat/x', 'git push -d origin feat/x', 'git push origin --delete feat/x', 'git push --mirror', 'git push --receive-pack=cmd /w/other main',
    'git push --exec=cmd origin main', 'git push https://example.com/r.git HEAD', 'git push /w/other main', 'git push origin main extra', 'git push origin a:b', 'git push origin HEAD:+x', 'git push --tags', 'git push --no-verify',
    'git log --output=/tmp/x', 'git diff --output=/tmp/x', 'git diff --output /tmp/x', 'git diff --no-index /dev/null /etc/hosts', 'git diff --ext-diff', 'git diff --textconv', 'git diff /dev/null /etc/hosts', 'git diff ../a ../b', 'git diff -- /etc/hosts', 'git log -- ../x', 'git diff C:/x/a C:/x/b',
    'git log --format=%H', 'git log -p', 'git log -n', 'git log -n x', 'git log -S x', 'git diff --color-moved', 'git diff -U9', 'git status -uall', 'git status --ignored',
    'git -c core.pager=cmd log', 'git log -c', 'git --git-dir=/x status', 'git --git-dir /x status', 'git status --git-dir=/x', 'git --work-tree=/x status', 'git -C', 'git -c a=b status',
    'git add -f x', 'git add --force x', 'git add -N x', 'git add -p', 'git add -i', 'git add -f', 'git add --intent-to-add x', 'git add \\-f',
    'git add a ; git reset --hard', 'git checkout .', 'git reset', 'git stash', 'git', 'git status | cat', 'git status &', 'git status 2>&1', 'git status; rm -rf x', 'git add {-f,x}', 'git status # c', 'ls',
  ];
  for (const c of bad) assert.notEqual(gitCheck(c, 'bash', REPO), null, c);
});

test('past the hard limit a refused Bash command says why; 5 refused calls in a row add the stop line; a call let through resets it', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 155000));
    const first = reason(run(lead, 'Bash', { command: 'git push --force origin main' }));
    assert.match(first, /only plain git add\/commit\/push\/status\/diff\/log/);
    assert.match(first, /this command was refused: git push option --force is not allowed/);
    assert.doesNotMatch(first, /calls refused/);
    assert.match(reason(run(lead, 'Bash', { command: 'git status | cat' })), /a pipe is not allowed/);
    assert.doesNotMatch(reason(run(lead, 'Agent', { description: 'x', prompt: 'y' })), /command was refused/, 'only Bash and PowerShell carry a command reason');
    const r4 = reason(run(lead, 'Read', { file_path: '/w/a.js' }));
    assert.doesNotMatch(r4, /calls refused/);
    const r5 = reason(run(lead, 'Grep', { pattern: 'x' }));
    assert.match(r5, /^5 calls refused: write the handoff now or give your final reply\. \[agent-companion\]/);
    assert.match(reason(run(lead, 'Grep', { pattern: 'x' })), /^6 calls refused:/);
    assert.equal(denied(run(lead, 'Write', { file_path: '/w/task-handoff.md', content: 'x' })), false);
    assert.doesNotMatch(reason(run(lead, 'Grep', { pattern: 'x' })), /calls refused/, 'a call let through ended the streak');
    assert.equal(rows().filter((x) => x.action === 'deny').length, 7, 'no hard cap: every refused call is still one row');
  } finally { fx.cleanup(); }
});

test('the file allowance needs a .md file whose name contains handoff', () => {
  for (const f of ['/w/task-handoff.md', 'C:\\w\\HANDOFF.MD', '/w/handoff-notes.md']) assert.equal(isHandoffPath(f), true, f);
  for (const f of ['/w/handoff.ts', '/w/src/handoff', '/w/pre-commit-handoff', '/w/a.txt:handoff', '/w/handoff.md/..//b.txt', '/w/handoff/app.js', '/w/notes.md', '', undefined]) assert.equal(isHandoffPath(f), false, String(f));
});

test('handoffFileWritten: only a successful Write or Edit of a handoff .md counts; Read, a failed Write and other files do not', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'agent.jsonl');
    const cases = [
      ['a successful Write', toolCall('Write', '/w/task-handoff.md') + toolResult('toolu_w1'), true],
      ['a successful Edit', toolCall('Edit', '/w/task-handoff.md') + toolResult('toolu_w1'), true],
      ['a Read only', toolCall('Read', '/w/task-handoff.md') + toolResult('toolu_w1'), false],
      ['a failed Write', toolCall('Write', '/w/task-handoff.md') + toolResult('toolu_w1', true), false],
      ['a failed Write then a good one', toolCall('Write', '/w/task-handoff.md', 'a1') + toolResult('a1', true) + toolCall('Write', '/w/task-handoff.md', 'a2') + toolResult('a2'), true],
      ['a Write of another file', toolCall('Write', '/w/notes.md') + toolResult('toolu_w1'), false],
      ['a Write of a source file with the word in its name', toolCall('Write', '/w/src/handoff.ts') + toolResult('toolu_w1'), false],
      ['a Write whose result is not in the tail yet', toolCall('Write', '/w/task-handoff.md'), true],
      ['a Bash heredoc to a handoff file', bashCall('cat > /w/task-handoff.md <<EOF\nnotes\nEOF') + toolResult('toolu_b1'), true],
      ['a Bash append', bashCall("echo 'more' >> /w/task-handoff.md") + toolResult('toolu_b1'), true],
      ['a Bash tee -a', bashCall('printf x | tee -a "/w/out/task-handoff.md"') + toolResult('toolu_b1'), true],
      ['a failed Bash write', bashCall('cat > /w/task-handoff.md <<EOF\nx\nEOF') + toolResult('toolu_b1', true, 'bash: /w/task-handoff.md: Permission denied'), false],
      ['a Bash write whose later command failed', bashCall('cat > /w/task-handoff.md <<EOF\nx\nEOF\ngit rev-parse nosuchref') + toolResult('toolu_b1', true, 'fatal: Needed a single revision'), true],
      ['a Bash cat of a handoff file', bashCall('cat /w/task-handoff.md') + toolResult('toolu_b1'), false],
      ['a Bash write of another file', bashCall('echo x > /w/notes.md') + toolResult('toolu_b1'), false],
      ['nothing', user('go') + turn('r1', 1000), false],
      ['a garbled tail', 'not json "tool_use"\n{"type":"assistant","message":{"content":[{"type":"tool_use"', false],
    ];
    for (const [name, body, want] of cases) { writeFileSync(f, body); assert.equal(handoffFileWritten(f), want, name); }
    assert.equal(handoffFileWritten(join(fx.dir, 'missing.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('SubagentStop: a Read of the handoff file does not stand in for writing it; a failed Write does not either', () => {
  for (const [body, blocked] of [
    [toolCall('Read', '/w/task-handoff.md') + toolResult('toolu_w1'), true],
    [toolCall('Write', '/w/task-handoff.md') + toolResult('toolu_w1', true), true],
    [toolCall('Edit', '/w/task-handoff.md') + toolResult('toolu_w1'), false],
  ]) {
    const fx = makeFixture();
    try {
      const { lead, agentFile } = layout(fx);
      writeFileSync(agentFile, user('go') + turn('r1', 120000) + body);
      const r = endRun(lead, 'STATUS: partial\nnot finished');
      assert.equal(r.json?.decision === 'block', blocked);
    } finally { fx.cleanup(); }
  }
});

test('finalIsComplete also accepts a reviewer verdict; handoffReturnPath is capped and cleaned', () => {
  for (const m of ['VERDICT: PASS', ['x', 'VERDICT: FIX', '- blocker'].join('\n'), 'verdict: pass', 'STATUS: done']) assert.equal(finalIsComplete(m), true, m);
  for (const m of ['VERDICT:', 'VERDICTS pass', 'STATUS: partial']) assert.equal(finalIsComplete(m), false, m);
  const d = mkdtempSync(join(tmpdir(), 'hrp-'));
  try {
    const long = `${d.replace(/\\/g, '/')}/${'a'.repeat(500)}-handoff.md`;
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${long}`), null, 'an over-long path cannot exist');
    writeFileSync(join(d, 'ab[31m-handoff.md'), '# handoff\n');
    const dirty = `${d.replace(/\\/g, '/')}/a\u0007b\u001b[31m-handoff.md`;
    assert.equal(handoffReturnPath(`DONE: partial, handoff at ${dirty}`), `${d.replace(/\\/g, '/')}/ab[31m-handoff.md`, 'control characters removed');
  } finally { rmSync(d, { recursive: true, force: true }); }
  assert.equal(handoffReturnPath('DONE: partial, handoff at \u0007\u001b'), null);
});

// --- 0.31.65 three-level ceiling: warn 110K (once), handoff 110K lower rungs / 130K higher rungs, hard stop 150K ---
const at = (lead, agentFile, ctx, agentType, env = DEFAULTS) => {
  writeFileSync(agentFile, user('go') + turn('r1', ctx));
  return run(lead, 'Bash', { command: 'ls' }, env, { agent_type: agentType });
};

test('0.31.65 lower rungs: no warn, the handoff notice at 110K', () => {
  for (const agentType of ['ac-haiku', 'ac-sonnet-low', 'ac-sonnet-medium']) {
    const fx = makeFixture();
    try {
      const { lead, agentFile } = layout(fx);
      assert.equal(at(lead, agentFile, 109000, agentType).stdout.trim(), '', `${agentType} at 109K`);
      assert.match(text(at(lead, agentFile, 111000, agentType)), /^\[agent-companion\] Context at 111K, limit 150K: finish the current step/, agentType);
      assert.deepEqual(rows().map((x) => [x.limit, x.action]), [['soft', 'notice']], `${agentType}: no warn row`);
    } finally { fx.cleanup(); }
  }
});

test('0.31.65 higher rungs: one warn at 110K, silence to 130K, the handoff notice at 130K', () => {
  for (const agentType of ['ac-sonnet-high', 'ac-sonnet-xhigh', 'ac-opus-medium', 'ac-opus-high', 'agent-companion:ac-opus-max']) {
    const line = /opus/.test(agentType) ? 120 : 130; // 0.31.66: the opus rungs hand off at 120K
    const fx = makeFixture();
    try {
      const { lead, agentFile } = layout(fx);
      assert.equal(at(lead, agentFile, 109000, agentType).stdout.trim(), '', `${agentType} at 109K`);
      const w = text(at(lead, agentFile, 111000, agentType));
      assert.match(w, new RegExp(`^\\[agent-companion\\] Context at 111K: about 39K left, then calls are refused`), agentType);
      assert.equal(at(lead, agentFile, 112000, agentType).stdout.trim(), '', `${agentType}: the warn is once`);
      assert.equal(at(lead, agentFile, line * 1000 - 1000, agentType).stdout.trim(), '', `${agentType} between the lines`);
      assert.match(text(at(lead, agentFile, line * 1000 + 1000, agentType)), new RegExp(`^\\[agent-companion\\] Context at ${line + 1}K, limit 150K: finish the current step`), agentType);
      assert.deepEqual(rows().map((x) => [x.limit, x.action, x.tokens]), [['warn', 'warn', 111000], ['soft', 'notice', line * 1000 + 1000]], agentType);
    } finally { fx.cleanup(); }
  }
});

test('0.31.65 the hard stop is at 150K for every rung', () => {
  for (const agentType of ['ac-haiku', 'ac-sonnet-low', 'ac-sonnet-high', 'ac-opus-xhigh']) {
    const fx = makeFixture();
    try {
      const { lead, agentFile } = layout(fx);
      assert.equal(denied(at(lead, agentFile, 149000, agentType)), false, `${agentType} at 149K`);
      assert.equal(denied(at(lead, agentFile, 151000, agentType)), true, `${agentType} at 151K`);
    } finally { fx.cleanup(); }
  }
});

test('0.31.65 the options override the defaults', () => {
  const env = (o) => ({ ...DEFAULTS, ...o });
  const HI = 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS';
  const WARN = 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_WARN_TOKENS';
  const LOW = 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS';
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    // high line moved to 120K: the handoff notice at 121K for a high rung
    assert.match(text(at(lead, agentFile, 121000, 'ac-sonnet-high', env({ [HI]: '120000' }))), /Context at 121K, limit 150K/);
  } finally { fx.cleanup(); }
  const fy = makeFixture();
  try {
    const { lead, agentFile } = layout(fy);
    // high 0 falls back to the lower line (110K): the handoff notice at 111K
    assert.match(text(at(lead, agentFile, 111000, 'ac-sonnet-high', env({ [HI]: '0' }))), /Context at 111K, limit 150K/);
  } finally { fy.cleanup(); }
  const fo = makeFixture();
  try {
    const { lead, agentFile } = layout(fo);
    // 0.31.66: an opus rung keeps its own line (120K) when the high option is 0 or less: no handoff notice at 111K, the notice at 121K
    assert.doesNotMatch(text(at(lead, agentFile, 111000, 'ac-opus-high', env({ [HI]: '0' }))), /limit 150K/);
    assert.match(text(at(lead, agentFile, 121000, 'ac-opus-high', env({ [HI]: '0' }))), /Context at 121K, limit 150K/);
  } finally { fo.cleanup(); }
  const fz = makeFixture();
  try {
    const { lead, agentFile } = layout(fz);
    // warn 0: no warn at 115K for a high rung
    assert.equal(at(lead, agentFile, 115000, 'ac-sonnet-xhigh', env({ [WARN]: '0' })).stdout.trim(), '');
  } finally { fz.cleanup(); }
  const fw = makeFixture();
  try {
    const { lead, agentFile } = layout(fw);
    // the lower line moved to 90K: a lower rung is told at 91K
    assert.match(text(at(lead, agentFile, 91000, 'ac-sonnet-low', env({ [LOW]: '90000' }))), /Context at 91K, limit 150K/);
  } finally { fw.cleanup(); }
});

test('0.31.65 threshold library: rung classes and lines', async () => {
  const lib = await import('../hooks/lib/handoff-limit.mjs');
  for (const t of ['ac-sonnet-high', 'ac-sonnet-xhigh', 'ac-opus-low', 'ac-opus-max', 'agent-companion:ac-opus-high']) assert.equal(lib.isHighRung(t), true, t);
  for (const t of ['ac-haiku', 'ac-sonnet-low', 'ac-sonnet-medium', 'general-purpose', '', undefined]) assert.equal(lib.isHighRung(t), false, String(t));
  assert.equal(lib.handoffThreshold('ac-sonnet-low'), 110000);
  assert.equal(lib.handoffThreshold('ac-opus-high'), 120000, '0.31.66: opus rungs hand off at 120K');
  assert.equal(lib.handoffThreshold('agent-companion:ac-opus-max'), 120000);
  assert.equal(lib.handoffThreshold('ac-sonnet-high'), 130000);
  assert.equal(lib.handoffThreshold('ac-sonnet-xhigh'), 130000);
  assert.equal(lib.warnThreshold('ac-opus-high'), 110000);
  assert.equal(lib.warnThreshold('ac-sonnet-low'), 0, 'warn equals the lower line: none');
  assert.equal(lib.warnThreshold('ac-sonnet-high'), 110000);
  assert.match(lib.warnText(111000, 130000, 150000), /^\[agent-companion\] Context at 111K: about 39K left, then calls are refused\. /);
  assert.match(lib.warnText(111000, 130000, 0), /Context at 111K \(handoff notice at 130K\): /); // no hard limit: the old text
});

test('0.31.65 threshold library: high rungs never hand off before the lower ones, nor past the hard stop', async () => {
  const lib = await import('../hooks/lib/handoff-limit.mjs');
  const keys = ['CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS', 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS'];
  const saved = keys.map((k) => process.env[k]);
  try {
    process.env[keys[0]] = '300000'; // base raised above the high default
    delete process.env[keys[1]];
    assert.equal(lib.handoffThreshold('ac-opus-high'), 300000, 'not earlier than the lower rungs');
    delete process.env[keys[0]];
    process.env[keys[1]] = '120000'; // hard stop below the high line: the notice would never be heard
    assert.equal(lib.handoffThreshold('ac-opus-high'), 110000);
    assert.equal(lib.handoffThreshold('ac-sonnet-low'), 110000);
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('0.31.66 the opus option holds when subagent_context_notice_high_tokens is 0 or less; a high rung that is not opus falls back to the base line', async () => {
  const lib = await import('../hooks/lib/handoff-limit.mjs');
  const keys = ['CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS', 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_OPUS_TOKENS'];
  const saved = keys.map((k) => process.env[k]);
  try {
    process.env[keys[0]] = '0';
    delete process.env[keys[1]];
    assert.equal(lib.handoffThreshold('ac-opus-high'), 120000, 'high 0: the opus rung keeps the opus default');
    assert.equal(lib.handoffThreshold('ac-sonnet-high'), 110000, 'high 0: a sonnet high rung stands at the base line');
    process.env[keys[0]] = '-1';
    assert.equal(lib.handoffThreshold('ac-opus-xhigh'), 120000, 'high below 0 behaves the same');
    process.env[keys[1]] = '125000';
    assert.equal(lib.handoffThreshold('ac-opus-high'), 125000, 'an explicit opus option overrides');
    process.env[keys[1]] = '0';
    assert.equal(lib.handoffThreshold('ac-opus-high'), 110000, 'both 0: the base line stands');
  } finally {
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
});

test('0.31.66 bashWritesHandoff matches the file NAME only: a directory called handoff does not count', async () => {
  const { bashWritesHandoff } = await import('../hooks/lib/handoff-limit.mjs');
  assert.equal(bashWritesHandoff('cat > docs/handoff/design.md <<EOF'), false, 'directory named handoff');
  assert.equal(bashWritesHandoff('echo x >> /w/handoff/notes.md'), false);
  assert.equal(bashWritesHandoff('tee C:\\w\\handoff\\design.md'), false, 'a Windows path with a handoff directory');
  assert.equal(bashWritesHandoff('cat > docs/handoff/task-handoff.md <<EOF'), true, 'file name matches');
  assert.equal(bashWritesHandoff('echo x >> fix-round-handoff.md'), true);
  assert.equal(bashWritesHandoff('tee -a "/w/x/api-handoff.md"'), true);
  assert.equal(bashWritesHandoff('cat > notes.md'), false);
  assert.equal(bashWritesHandoff(undefined), false);
});

// --- 0.36.20: the closing line is not always the exact words; the worker's own writes decide ---------------------
// A worker that hit its limit closes with "STATUS: partial. Handoff at <path>" (the reporting contract's STATUS line first). The lead must still be told,
// and a worker that only names the handoff it was started from, a done or blocked worker, or a placeholder must not be.
const leadNoticeFor = ({ msg, body, mkFile = true, brief = 'go', file = 'task-handoff.md', ctx = 100000, limitRows = [] }) => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    const hf = join(fx.dir, file).replace(/\\/g, '/');
    if (mkFile) writeFileSync(hf, '# handoff\n');
    if (limitRows.length) { mkdirSync(telemetryDir(), { recursive: true }); appendFileSync(join(telemetryDir(), 'handoff-limit.jsonl'), limitRows.map((r) => JSON.stringify({ at: Date.now(), session_id: SID, agent_id: AGENT, ...r }) + '\n').join('')); }
    writeFileSync(agentFile, user(brief.replace('{hf}', hf)) + turn('r1', ctx) + (body ? body(hf) : ''));
    endRun(lead, msg(hf));
    const t = text(runHook('hooks/runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: lead, prompt: 'go' }, { env: ON }));
    return { told: t.includes('handed off:'), t, rows: rows().map((x) => x.action) };
  } finally { fx.cleanup(); }
};

test('0.36.20 the lead is told when the worker wrote its own handoff and closed with STATUS: partial and a path in other words', () => {
  const word = (hf) => `STATUS: partial. Handoff at ${hf}`;
  let r = leadNoticeFor({ msg: word, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1') });
  assert.equal(r.told, true, r.t); assert.deepEqual(r.rows, ['return']);
  assert.match(r.t, /handoff at .*task-handoff\.md/);
  r = leadNoticeFor({ msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: null });
  assert.equal(r.told, true, 'the exact words after a STATUS: partial prefix need no extra proof');
  r = leadNoticeFor({ msg: (hf) => `STATUS: partial\nFILES: x.mjs\nHandoff: \`${hf}\``, body: (hf) => toolCall('Edit', hf) + toolResult('toolu_w1') });
  assert.equal(r.told, true, 'a path on its own line, the worker edited it');
  r = leadNoticeFor({ msg: word, body: (hf) => bashCall(`cat > ${hf} <<EOF\nnotes\nEOF`) + toolResult('toolu_b1') });
  assert.equal(r.told, true, 'a handoff written through a shell command counts as the worker\'s own');
});

test('0.36.20 the lead is not told: no own write, the handoff it started from, a failed write, a done or blocked worker, a placeholder, a file that is gone', () => {
  const word = (hf) => `STATUS: partial. Handoff at ${hf}`;
  const told = (o) => leadNoticeFor(o).told;
  assert.equal(told({ msg: word, body: null }), false, 'names a file it never wrote');
  assert.equal(told({ msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: null, brief: 'continue from {hf}' }), false, 'the handoff it was started from');
  assert.equal(told({ msg: word, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1', true) }), false, 'the write failed');
  assert.equal(told({ msg: (hf) => `STATUS: done\nDONE: partial, handoff at ${hf}`, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1') }), false, 'a done worker');
  assert.equal(told({ msg: (hf) => `STATUS: blocked\nHandoff at ${hf}`, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1') }), false, 'a blocked worker');
  assert.equal(told({ msg: () => 'STATUS: partial. Handoff at <path>', body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1') }), false, 'a placeholder');
  assert.equal(told({ msg: word, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1'), mkFile: false }), false, 'the hook still checks that the file exists');
  assert.equal(told({ msg: (hf) => `STATUS: partial\nNotes in ${hf.replace('task-handoff', 'task-detail')}`, body: null }), false, 'a detail file is not a handoff');
});

// The end guard reads the declared file the same way the lead's notice does: a worker past the soft limit that declared a state file it wrote itself
// (a name without "handoff") has handed off; the same message without the write is asked once. (A handoff-named file written by the worker ended the guard before 0.36.20 too.)
test('0.36.20 SubagentStop: a worker past the soft limit that declared a file it wrote itself, whatever its name, is not asked to write another', () => {
  const state = (wrote) => {
    const fx = makeFixture();
    try {
      const { lead, agentFile } = layout(fx);
      const sf = join(fx.dir, 'pd8-build-state.md').replace(/\\/g, '/');
      writeFileSync(sf, '# state\n');
      writeFileSync(agentFile, user('go') + turn('r1', 120000) + (wrote ? toolCall('Write', sf) + toolResult('toolu_w1') : ''));
      const r = endRun(lead, `STATUS: partial. DONE: partial, handoff at ${sf}`);
      return { out: r.stdout.trim(), blocks: rows().filter((x) => x.action === 'end-block').length };
    } finally { fx.cleanup(); }
  };
  const own = state(true);
  assert.equal(own.out, ''); assert.equal(own.blocks, 0, 'its own write of the declared file: handed off');
  const not = state(false);
  assert.match(not.out, /"decision":"block"/); assert.equal(not.blocks, 1, 'the same words with no write of its own: asked once');
});

// The lead's notice for a form other than the exact DONE words needs a sign that the worker was near a limit: a warn, soft, hard or end-block row of its own,
// or its context at the warn line (110K here). The plugin's own "return" row is no sign.
test('0.36.20 the lead is not told: a small-context worker that wrote a routine handoff, a finished worker that labels its deliverable "Handoff:"', () => {
  const wrote = (c) => (hf) => toolCall('Write', hf, 'toolu_w1', c) + toolResult('toolu_w1'); // the worker's own write, its context c at that call
  const small = wrote(50000);
  const told = (o) => leadNoticeFor({ ctx: 50000, body: small, ...o }).told;
  assert.equal(told({ msg: (hf) => `STATUS: partial. Handoff at ${hf}` }), false, 'blocked by something else: a routine handoff at 50K, no row');
  assert.equal(told({ msg: (hf) => `STATUS: partial\nBlocked: waiting on the reviewer.\nHandoff: \`${hf}\`` }), false, 'a Handoff label at 50K');
  assert.equal(told({ msg: (hf) => `STATUS: partial\nthe state is in ${hf}` }), false, 'a named path at 50K');
  assert.equal(told({ msg: (hf) => `STATUS: done\nHandoff: ${hf}` }), false, 'a finished worker labelling its deliverable');
  assert.equal(told({ msg: (hf) => `STATUS: partial. Handoff at ${hf}`, limitRows: [{ limit: 'soft', action: 'return' }] }), false, 'the plugin\'s own return row is no sign');
  assert.equal(told({ msg: (hf) => `STATUS: partial. Handoff at ${hf}`, limitRows: [{ limit: 'soft', action: 'notice', agent_id: 'another-worker' }] }), false, 'another worker\'s row is no sign');
});

test('0.36.20 the lead is told when the worker was near a limit, in each wording; the exact DONE words need no sign', () => {
  const wrote = (c) => (hf) => toolCall('Write', hf, 'toolu_w1', c) + toolResult('toolu_w1'); // the worker's own write, its context c at that call
  const small = wrote(50000);
  const wordings = {
    'handoff at': (hf) => `STATUS: partial. Handoff at ${hf}`,
    'a Handoff label': (hf) => `STATUS: partial\nFILES: x.mjs\nHandoff: \`${hf}\``,
    'a named path': (hf) => `STATUS: partial\nstopped at the limit, the state is in ${hf}`,
    'the exact words after STATUS': (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`,
  };
  for (const [name, msg] of Object.entries(wordings)) {
    assert.equal(leadNoticeFor({ msg, body: wrote(111000), ctx: 111000 }).told, true, `${name}: its context at the warn line`);
    assert.equal(leadNoticeFor({ msg, body: small, ctx: 50000, limitRows: [{ limit: 'soft', action: 'notice' }] }).told, true, `${name}: a soft row of its own at 50K`);
  }
  assert.equal(leadNoticeFor({ msg: wordings['the exact words after STATUS'], body: small, ctx: 50000 }).told, true, 'the exact words at 50K with no row: no sign needed');
  assert.equal(leadNoticeFor({ msg: wordings['handoff at'], body: wrote(109000), ctx: 109000 }).told, false, 'just under the line, no row');
});

test('0.36.20 a declared file counts whatever its name when the worker wrote it (the exact words or a Handoff label); a state file only mentioned does not', () => {
  const o = { file: 'pd8-build-state.md' };
  const wrote = (hf) => toolCall('Write', hf) + toolResult('toolu_w1');
  const t = (x) => leadNoticeFor({ ...o, ...x });
  let r = t({ msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: wrote });
  assert.equal(r.told, true, r.t); assert.deepEqual(r.rows, ['return']); assert.match(r.t, /handoff at .*pd8-build-state\.md/);
  assert.equal(t({ msg: (hf) => `DONE: partial, handoff at ${hf}`, body: (hf) => bashCall(`cat > ${hf} <<EOF\nx\nEOF`) + toolResult('toolu_b1') }).told, true, 'a shell write of a non-handoff name');
  assert.equal(t({ msg: (hf) => `STATUS: partial\nHandoff: \`${hf}\``, body: (hf) => toolCall('Edit', hf) + toolResult('toolu_w1') }).told, true, 'a Handoff label');
  assert.equal(t({ msg: (hf) => `STATUS: partial. Handoff at ${hf}`, body: wrote }).told, true, 'a Handoff at label');
  for (const [why, x] of Object.entries({
    'not written by the worker (exact words)': { msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: null },
    'not written by the worker (label)': { msg: (hf) => `STATUS: partial\nHandoff: ${hf}`, body: null },
    'only mentioned in prose': { msg: (hf) => `STATUS: partial\nthe state is in ${hf}`, body: wrote },
    'only in a FILES list': { msg: (hf) => `STATUS: partial\nFILES: ${hf}, a.mjs`, body: wrote },
    'a State label': { msg: (hf) => `STATUS: partial\nState: ${hf}`, body: wrote },
    'the write failed': { msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: (hf) => toolCall('Write', hf) + toolResult('toolu_w1', true) },
    'a blocked worker': { msg: (hf) => `STATUS: blocked\nHandoff: ${hf}`, body: wrote },
    'a placeholder': { msg: () => 'STATUS: partial\nHandoff: <path>.md', body: wrote },
    'the file is gone (the disk check stays)': { msg: (hf) => `STATUS: partial. DONE: partial, handoff at ${hf}`, body: wrote, mkFile: false },
  })) assert.equal(t(x).told, false, why);
});

test('0.36.20 limitRowFor and nearLimit: a warn, soft or hard row of the worker\'s own counts, the plugin\'s return row and another worker\'s row do not; the context line is the warn line, else the soft line', () => {
  const fx = makeFixture();
  try {
    const dir = telemetryDir(); mkdirSync(dir, { recursive: true });
    const put = (rs) => writeFileSync(join(dir, 'handoff-limit.jsonl'), rs.map((r) => JSON.stringify({ at: 1, session_id: SID, ...r }) + '\n').join(''));
    const row = (limit, action, agent_id = AGENT) => ({ agent_id, limit, action });
    for (const [limit, action] of [['warn', 'notice'], ['soft', 'notice'], ['soft', 'end-block'], ['hard', 'deny'], ['hard', 'end-block']]) { put([row(limit, action)]); assert.equal(limitRowFor(AGENT), true, `${limit} ${action}`); }
    put([row('soft', 'return')]); assert.equal(limitRowFor(AGENT), false, 'the plugin\'s return row');
    put([row('soft', 'notice', 'someone-else')]); assert.equal(limitRowFor(AGENT), false, 'another worker');
    put([row('soft', 'notice', AGENT + '-2')]); assert.equal(limitRowFor(AGENT), false, 'an id that only contains this one');
    put([]); assert.equal(limitRowFor(AGENT), false, 'an empty log'); assert.equal(limitRowFor(undefined), false);
    rmSync(join(dir, 'handoff-limit.jsonl'), { force: true }); assert.equal(limitRowFor(AGENT), false, 'no log');
    // the context line: the warn line where there is one (ac-sonnet-low has none: its soft line is 110K), else the handoff line
    const p = { agent_id: AGENT, agent_type: 'ac-sonnet-low' };
    assert.equal(nearLimit(p, 109000), false); assert.equal(nearLimit(p, 110000), true); assert.equal(nearLimit(p, undefined), false); assert.equal(nearLimit(p, null), false);
    put([row('warn', 'notice')]); assert.equal(nearLimit(p, 10), true, 'a row alone is enough');
  } finally { fx.cleanup(); }
});

// 0.36.24: PowerShell 5.1 ends a '...' string at U+2018 to U+201B and a "..." string at U+201C to U+201E; scan() sees ASCII quotes only.
// The curly characters are built here (a literal one trips the push leak scan).
const Q = (n) => String.fromCharCode(n);
const [L1, R1, L2, R2, LOW1, HIGH1, LOW2] = [0x2018, 0x2019, 0x201C, 0x201D, 0x201A, 0x201B, 0x201E].map(Q);
const PS_EXPLOITS = {
  c03: `git commit -m 'a${R1}; Set-Content x y; ${L1}b'`,
  c04: `git commit -m "a${R2}; Set-Content x y; ${L2}b"`,
  c05: `git add ${L1}a'; Set-Content x y; ${L1}b'`,
  c06: `git commit -m 'a\`${R1}; Set-Content x y; ${L1}b'`,
  c13: `git log ${L1}--output=f${R1}`,
  c14: `git diff ${L1}--output=f${R1}`,
  c18: `git commit -m 'a${LOW1}; Set-Content x y; ${HIGH1}b'`,
  c19: `git commit -m "a${LOW2}; Set-Content x y; ${L2}b"`,
  c20: `git commit -m 'a${R1} $(Set-Content x y) ${L1}b'`,
  c22: `git diff ${L1}--no-index${R1} ${L1}C:/a${R1} ${L1}C:/b${R1}`,
};

test('gitCheck(command, powershell): any curly quote U+2018..U+201E is refused with the non-ASCII reason', () => {
  for (const [id, c] of Object.entries(PS_EXPLOITS)) {
    const why = gitCheck(c, 'powershell');
    assert.match(String(why), /non-ASCII characters as quotes or spaces.*plain ASCII/, id);
  }
  for (const n of [0x2018, 0x2019, 0x201A, 0x201B, 0x201C, 0x201D, 0x201E]) assert.notEqual(gitCheck(`git status ${Q(n)}`, 'powershell'), null, n.toString(16));
  assert.equal(refusal({ tool_name: 'PowerShell', tool_input: { command: PS_EXPLOITS.c03 } })?.includes('non-ASCII'), true);
});

test('gitCheck(command, powershell): ASCII-only commands that pass today still pass', () => {
  for (const c of ['git status', 'git add -A && git commit -m "wip"', "git commit -m 'wip: the fix'", 'git diff --stat', 'git log -5', 'git push', 'git add src/a.js; git status']) {
    assert.equal(gitCheck(c, 'powershell', REPO), null, c);
    assert.equal(gitCheck(c, 'powershell', REPO), gitCheck(c, 'bash', REPO), c);
  }
  assert.equal(gitCheck('git status', 'powershell'), gitCheck('git status', 'bash'));
});

test('gitCheck(command) in Bash is unchanged by 0.36.24: the same curly strings give the 0.36.23 result', () => {
  // 0.36.23 accepted every one of these in Bash (a curly quote is a plain character there); a non-null result before stays refused.
  for (const [id, c] of Object.entries(PS_EXPLOITS)) {
    assert.equal(gitCheck(c), null, id);
    assert.equal(gitCheck(c, 'bash'), null, id);
    assert.equal(refusal({ tool_name: 'Bash', tool_input: { command: c } }), null, id);
  }
  assert.notEqual(gitCheck(`git commit -m ${L1}hello${R1}`), null, 'a curly -m is not a quoted literal: refused as before');
  assert.notEqual(gitCheck(`git status | cat`), null);
});

test('gitCheck(command, powershell): the Unicode spaces PowerShell splits arguments at, and any other non-ASCII character, are refused', () => {
  const spaces = [0x00A0, 0x0085, 0x1680, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000];
  for (const n of [...spaces, 0x2017, 0x201F, 0x00E9, 0x4E2D]) {
    const why = gitCheck(`git log x${Q(n)}--output=C:/some/file`, 'powershell');
    assert.match(String(why), /non-ASCII characters as quotes or spaces/, n.toString(16));
    assert.doesNotMatch(String(gitCheck(`git log x${Q(n)}--output=C:/some/file`)), /non-ASCII/, 'Bash does not use the new rule: ' + n.toString(16));
  }
  assert.match(String(gitCheck(`git commit -m 'wip${Q(0x00A0)}done${Q(0x2003)}'`, 'powershell')), /non-ASCII/);
});

test('gitCheck(command, powershell): tab, CR and LF still pass; the record and deliverable tools are untouched by the rule, non-ASCII content included', () => {
  assert.equal(gitCheck('git add -A\r\n\tgit status', 'powershell'), null);
  const rec = 'C:/work/out/job-handoff.md';
  for (const name of ['Write', 'Edit', 'MultiEdit', 'Read']) {
    const input = { file_path: rec, content: `caf${Q(0x00E9)} ${Q(0x2018)}x${Q(0x2019)}${Q(0x00A0)}`, new_string: `${Q(0x3000)}`, old_string: 'a' };
    assert.equal(refusal({ tool_name: name, tool_input: input }), null, name);
  }
});

const AUTO = { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'true' };
test('a slow git: the refusal goes out without writing the record, inside the 5 s handler timeout', () => {
  const fx = makeFixture();
  try {
    const { lead, agentFile } = layout(fx);
    writeFileSync(agentFile, user('go') + turn('r1', 155000));
    const preload = join(fx.dir, 'slow-git.mjs');
    // Each git call takes 800 ms longer (the delay is in this test's preload, not in the code under test).
    writeFileSync(preload, "import cp from 'node:child_process';\nimport { syncBuiltinESMExports } from 'node:module';\nconst real = cp.spawnSync;\ncp.spawnSync = (cmd, ...rest) => { if (cmd === 'git') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800); return real(cmd, ...rest); };\nsyncBuiltinESMExports();\n");
    const slow = { ...AUTO, AC_GIT_SCOPE_TIMEOUT_MS: '3500', NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` };
    const r = run(lead, 'Bash', { command: 'git push origin main' }, slow);
    assert.equal(denied(r), true, r.stdout + r.stderr);
    assert.doesNotMatch(reason(r), /The record is at/);
    // with git answering at its usual speed the same call writes and names the record
    const next = run(lead, 'Bash', { command: 'git push origin main' }, AUTO);
    assert.match(reason(next), /The record is at/);
  } finally { fx.cleanup(); }
});

test('under a ban the refusal offers no record, held or not', () => {
  for (const held of [false, true]) {
    const t = denyText(160000, 150000, 'writer', 'no', held, '/tmp/w/x-auto-handoff.md', { banned: true, tool: 'Bash', deliverable: null });
    assert.match(t, /write no handoff record/);
    assert.doesNotMatch(t, /the record is at|appends to or reads of|write a handoff file|x-auto-handoff/i);
  }
});
