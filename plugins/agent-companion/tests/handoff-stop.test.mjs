// A worker stopped at the hard context limit finishes its handoff at the first try (0.36.23). hooks/subagent-context.mjs (PreToolUse, inside a
// subagent) lets three more things through past the hard limit, and nothing else: a Bash command the parser in hooks/lib/handoff-append.mjs accepts,
// Grep of the worker's own record, and Write/Edit/MultiEdit/Read of the one deliverable the brief names. The texts that ask a worker to add to its
// record now name the tool. The post-release hold shares the code and must stay as it was. Run through the real hook as a child process, as
// tests/handoff-limit.test.mjs does; fixture transcripts, invented names.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { initRepo, tempRepo } from './git-repo.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { denyText, endGuardText, hardCheck, handoffExtra } from '../hooks/lib/handoff-limit.mjs';
import { subagentNoticeText, HANDOFF_RETURN, HANDOFF_FIELDS } from '../hooks/lib/subagent-context.mjs';
import { holdWaitText } from '../hooks/lib/release-watch-state.mjs';
import { isDesignedDeny } from '../hooks/lib/designed-denies.mjs';
import { shellHandoffCheck, briefDeliverable } from '../hooks/lib/handoff-append.mjs';
import { createEvidence } from '../hooks/lib/handoff-final.mjs';
import { NEXT_STEPS_HEADING } from '../hooks/lib/auto-handoff.mjs';

const SID = 'sess-stop';
const AGENT = 'worker-stop-test-1';
const ON = {
  CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'true', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_REPEAT_TOKENS: '15000',
  CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '110000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS: '110000',
};
const turn = (id, ctx) => `${JSON.stringify({
  type: 'assistant', requestId: id,
  message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: ctx - 1005, cache_creation_input_tokens: 1000 } },
})}\n`;
const user = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t } })}\n`;
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny';
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const notice = (r) => String(r.json?.hookSpecificOutput?.additionalContext || '');

// A worker at 118K that has been told (so the plugin wrote its record), then at 155K. `brief` names where outputs go.
function worker(fx, briefOf, { agentType = 'ac-sonnet-high', pastHard = true, id = '1' } = {}) {
  const AGENT = `worker-stop-test-${id}`;
  initRepo(fx.dir); // the worker's own tree
  const proj = join(fx.dir, 'projects', 'proj-s');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(proj, `${SID}.jsonl`);
  writeFileSync(lead, '');
  const agentFile = join(sub, `agent-${AGENT}.jsonl`);
  const dir = join(fx.dir, 'tasks', id).replace(/\\/g, '/');
  mkdirSync(dir, { recursive: true });
  const brief = briefOf(dir);
  writeFileSync(agentFile, user(brief) + turn('r1', 118000));
  const call = (tool, input) => runHook('hooks/subagent-context.mjs', {
    hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd: fx.dir, permission_mode: 'default',
    agent_id: AGENT, agent_type: agentType, tool_name: tool, tool_input: input, tool_use_id: 'toolu_1',
  }, { env: ON });
  const first = call('Bash', { command: 'ls' });
  // A writer's record sits next to its deliverable; a read-only worker's is in the plugin's state folder.
  const stateDir = join(fx.dir, '.claude', 'agent-companion', 'state', 'auto-handoff').replace(/\\/g, '/');
  let record = null;
  for (const d of [dir, stateDir]) {
    let names = [];
    try { names = readdirSync(d); } catch { /* none */ }
    const recName = names.find((f) => /-auto-handoff\.md$/.test(f));
    if (recName && !record) record = `${d}/${recName}`;
  }
  if (pastHard) writeFileSync(agentFile, user(brief) + turn('r1', 118000) + turn('r2', 155000));
  return { dir, call, record, first, agentFile, brief };
}
const WRITER_NO_DELIVERABLE = (dir) => `TYPE: bounded-feature\nROLE: writer\nGOAL: build the widget.\nWrite your handoff to ${dir}/widget-handoff.md. Exact marker: ZETA-42.`;
const WRITER = (dir) => `TYPE: bounded-feature\nROLE: writer\nGOAL: build the widget.\nWrite your detail to ${dir}/widget-detail.md.\nRead the input plan ${dir}/input-plan.md first.`;
const READONLY = (dir) => `TYPE: code-review\nROLE: reviewer\nGOAL: review the widget.\nWrite your review to ${dir}/widget-review.md.`;
const denyRows = () => { try { return readJsonl(join(telemetryDir(), 'handoff-limit.jsonl')).filter((x) => x.action === 'deny'); } catch { return []; } };

test('Bash: a plain append to the worker\'s own record passes past the hard limit; every neighbour stays refused', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    assert.ok(w.record, 'the plugin wrote the record at the first notice');
    for (const command of [`echo 'step one: fix the parser' >> ${w.record}`, `printf '%s\\n' 'step two' >> ${w.record}`, `cat >> ${w.record} <<'EOF'\nstep three\nline two\nEOF`]) {
      const r = w.call('Bash', { command });
      assert.equal(denied(r), false, command);
    }
    const no = [
      `echo x >> ${w.dir}/other-handoff.md`, // another handoff .md
      `echo x >> ${w.dir}/ac-sonnet-high-zzzzxxxx-auto-handoff.md`, // another agent's record
      `echo x > ${w.record}`, // would erase it
      `echo x >> ${w.record} && git status`, // a second command
      `echo x | tee -a ${w.record}`,
      `git log --format=%H`, 'node --test tests/a.test.mjs', 'cat src/app.js', `echo x >> ${w.dir}/input-plan.md`,
    ];
    for (const command of no) assert.equal(denied(w.call('Bash', { command })), true, command);
    // Plain git still passes, as before.
    for (const command of ['git status', 'git add -A && git commit -m "wip"', 'git push']) assert.equal(denied(w.call('Bash', { command })), false, command);
  } finally { fx.cleanup(); }
});

test('PowerShell stays git-only: an append to the record is refused, plain git passes', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    assert.equal(denied(w.call('PowerShell', { command: `echo 'x' >> ${w.record}` })), true);
    assert.equal(denied(w.call('PowerShell', { command: `Add-Content ${w.record} x` })), true);
    assert.equal(denied(w.call('PowerShell', { command: 'git status' })), false);
  } finally { fx.cleanup(); }
});

test('Grep passes only when its path is exactly the worker\'s own record', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    assert.equal(denied(w.call('Grep', { pattern: 'NEXT', path: w.record })), false);
    assert.equal(denied(w.call('Grep', { pattern: 'NEXT', path: w.record, output_mode: 'content', '-n': true })), false);
    for (const input of [
      { pattern: 'NEXT', path: w.dir }, // a folder
      { pattern: 'NEXT', path: `${w.dir}/ac-sonnet-high-zzzzxxxx-auto-handoff.md` }, // another agent's record
      { pattern: 'NEXT', path: `${w.dir}/widget-detail.md` }, { pattern: 'NEXT' }, { pattern: 'NEXT', path: 'src' },
      { pattern: 'NEXT', path: `${w.record}x` },
    ]) assert.equal(denied(w.call('Grep', input)), true, JSON.stringify(input));
  } finally { fx.cleanup(); }
});

test('Write, Edit, MultiEdit and Read pass for exactly the one deliverable the brief names; the input plan and source files stay refused', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const del = `${w.dir}/widget-detail.md`;
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'Read']) assert.equal(denied(w.call(tool, { file_path: del, content: 'x' })), false, tool);
    for (const file_path of [`${w.dir}/input-plan.md`, `${w.dir}/other-detail.md`, `${w.dir}/widget-detail.md.bak`, `${w.dir}/sub/widget-detail.md`, `${w.dir}/src/widget.mjs`, 'src/app.mjs']) {
      for (const tool of ['Write', 'Edit', 'Read']) assert.equal(denied(w.call(tool, { file_path, content: 'x' })), true, `${tool} ${file_path}`);
    }
    // A handoff .md still passes, as before; a brief that names no deliverable gives no new file.
    assert.equal(denied(w.call('Write', { file_path: `${w.dir}/widget-handoff.md`, content: 'x' })), false);
    const n = worker(fx, WRITER_NO_DELIVERABLE, { id: '2' });
    assert.equal(denied(n.call('Write', { file_path: `${n.dir}/widget-detail.md`, content: 'x' })), true, 'no deliverable named: a detail file is not allowed');
  } finally { fx.cleanup(); }
});

test('a brief that names its file relative to the worker\'s folder: the hook finds it through the payload cwd, and the refusal names it', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, () => 'TYPE: bounded-feature\nROLE: writer\nGOAL: build the widget.\nWrite your detail to tasks/3/widget-detail.md.', { id: '3' });
    const del = join(fx.dir, 'tasks', '3', 'widget-detail.md').replace(/\\/g, '/');
    for (const tool of ['Write', 'Edit', 'Read']) assert.equal(denied(w.call(tool, { file_path: del, content: 'x' })), false, tool);
    const other = w.call('Write', { file_path: join(fx.dir, 'tasks', '3', 'other-detail.md').replace(/\\/g, '/'), content: 'x' });
    assert.equal(denied(other), true);
    assert.ok(reason(other).includes(del), 'the refusal names the file the brief named');
  } finally { fx.cleanup(); }
});

test('below the hard limit nothing is new: no deny, no row, and the lookups are never made', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER, { pastHard: false });
    for (const [tool, input] of [['Grep', { pattern: 'x', path: w.dir }], ['Bash', { command: `echo x >> ${w.dir}/other-handoff.md` }], ['Write', { file_path: `${w.dir}/input-plan.md` }]]) {
      assert.equal(denied(w.call(tool, input)), false, tool);
    }
    assert.equal(denyRows().length, 0);
    // The library: under the limit, or for a call the limit already allows, the finders are not asked.
    const boom = { record() { throw new Error('asked'); }, deliverable() { throw new Error('asked'); } };
    const cfg = { on: true, hard: 150000 };
    assert.equal(hardCheck({ tool_name: 'Grep', tool_input: { pattern: 'x' }, agent_type: 'ac-sonnet-high' }, { ctx: 100000 }, cfg, boom), null);
    assert.equal(hardCheck({ tool_name: 'Bash', tool_input: { command: 'git status' }, agent_type: 'ac-sonnet-high' }, { ctx: 155000 }, cfg, boom), null);
    assert.equal(hardCheck({ tool_name: 'Write', tool_input: { file_path: '/w/a-handoff.md' }, agent_type: 'ac-sonnet-high' }, { ctx: 155000 }, cfg, boom), null);
  } finally { fx.cleanup(); }
});

test('an error in the lookups is the old answer; the record switch (subagent_auto_handoff off) gives no record', () => {
  const p = { tool_name: 'Grep', tool_input: { pattern: 'x', path: '/w/rec-auto-handoff.md' } };
  assert.equal(handoffExtra(p, { record() { throw new Error('boom'); }, deliverable: () => null, platform: 'linux' }), null);
  assert.equal(handoffExtra(p, { record: () => null, deliverable: () => null, platform: 'linux' }), null);
  assert.equal(handoffExtra(p, null), null);
  assert.equal(handoffExtra(p, { record: () => '/w/rec-auto-handoff.md', deliverable: () => null, platform: 'linux' }), true);
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    // Switch off after the record exists: the record is no longer the worker's to use.
    const off = runHook('hooks/subagent-context.mjs', {
      hook_event_name: 'PreToolUse', session_id: SID, transcript_path: join(fx.dir, 'projects', 'proj-s', `${SID}.jsonl`), cwd: fx.dir, permission_mode: 'default',
      agent_id: AGENT, agent_type: 'ac-sonnet-high', tool_name: 'Grep', tool_input: { pattern: 'x', path: w.record }, tool_use_id: 'toolu_2',
    }, { env: { ...ON, CLAUDE_PLUGIN_OPTION_SUBAGENT_AUTO_HANDOFF: 'false' } });
    assert.equal(denied(off), true);
  } finally { fx.cleanup(); }
});

test('handoffExtra on both platforms: the same file by its other spelling passes on Windows only where the rules say so', () => {
  const win = { record: () => 'C:\\Work\\Out\\a-1234-auto-handoff.md', deliverable: () => 'C:\\Work\\Out\\widget-detail.md', platform: 'win32' };
  const g = (path) => ({ tool_name: 'Grep', tool_input: { pattern: 'x', path } });
  assert.equal(handoffExtra(g('c:/work/out/A-1234-auto-handoff.md'), win), true, 'drive letter, slashes and case do not matter on Windows');
  assert.equal(handoffExtra(g('C:/Work/Out'), win), null);
  assert.equal(handoffExtra(g('C:/Work/Out/../Out/a-1234-auto-handoff.md'), win), null, 'a .. segment is never trusted');
  const w = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  assert.equal(handoffExtra(w('C:/WORK/out/widget-detail.md'), win), true);
  assert.equal(handoffExtra(w('C:/Work/Out/other-detail.md'), win), null);
  const lin = { record: () => '/w/out/a-1234-auto-handoff.md', deliverable: () => '/w/out/widget-detail.md', platform: 'linux' };
  assert.equal(handoffExtra(g('/w/out/a-1234-auto-handoff.md'), lin), true);
  assert.equal(handoffExtra(g('/w/out/A-1234-auto-handoff.md'), lin), null, 'case counts on Linux');
  assert.equal(handoffExtra(g('/w/out/'), lin), null);
  assert.equal(handoffExtra(w('/w/out/widget-detail.md'), lin), true);
  assert.equal(handoffExtra(w('/w/out/Widget-detail.md'), lin), null);
  assert.equal(handoffExtra({ tool_name: 'Read', tool_input: { file_path: '/w/src/a.mjs' } }, lin), null);
  assert.equal(handoffExtra({ tool_name: 'Agent', tool_input: {} }, lin), null);
  assert.equal(handoffExtra({ tool_name: 'PowerShell', tool_input: { command: `echo x >> /w/out/a-1234-auto-handoff.md` } }, lin), null, 'PowerShell is git-only');
});

test('a refused shell command gives the parser\'s reason when it was aimed at the record, else the git reason, and the text names what to do', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const aimed = `echo "$(date)" >> ${w.record}`;
    // The hook child always runs on the real platform; a simulated-Linux run of this file still has a Windows child, so the parser's reason is taken on either.
    const whys = ['win32', 'linux'].map((pf) => shellHandoffCheck(aimed, { record: w.record, deliverable: `${w.dir}/widget-detail.md` }, pf)).filter(Boolean);
    assert.ok(whys.length > 0, 'the parser refuses it');
    const r = w.call('Bash', { command: aimed });
    assert.equal(denied(r), true);
    assert.ok(whys.some((parserWhy) => reason(r).includes(`this command was refused: ${parserWhy}.`)), reason(r));
    assert.doesNotMatch(reason(r), /is not git/);
    // The refresh happened on the first refusal; every later one says only Read, then Edit.
    assert.match(reason(r), /Read it again \(it was refreshed\), then Edit it to add at most 10 lines of next steps under its heading\./);
    const other = w.call('Bash', { command: 'node --test tests/a.test.mjs' });
    assert.match(reason(other), /this command was refused: "node" is not git\./);
    assert.match(reason(other), /: Read it, then Edit it to add at most 10 lines of next steps under its heading\./);
    assert.doesNotMatch(reason(other), /it was refreshed/);
    // The same words, either way, say what passes and what to do instead.
    for (const t of [reason(r), reason(other)]) {
      assert.match(t, /Bash allows plain git add\/commit\/push\/status\/diff\/log or plain appends to or reads of the record or the deliverable by full path \(no sed -i, other file or other pipe\)/);
      assert.doesNotMatch(t, /no cd/);
      assert.match(t, /Findings go to .*widget-detail\.md; Write or Edit works on it\./);
    }
    // PowerShell: the old git-only sentence, no claim about appends.
    const ps = w.call('PowerShell', { command: 'echo x' });
    assert.match(reason(ps), /Bash and PowerShell allow only plain git add\/commit\/push\/status\/diff\/log \(no pipe, redirect/);
    assert.doesNotMatch(reason(ps), /plain appends to or reads of/);
  } finally { fx.cleanup(); }
});

test('the deny at the hard limit through the hook: the full text for a writer with and without a deliverable, and for a read-only worker', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const a = reason(w.call('Agent', { description: 'x', prompt: 'y' })).replace(/\\/g, '/');
    const del = `${w.dir}/widget-detail.md`;
    assert.equal(a, `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. `
      + `The record is at ${w.record}: Read it again (it was refreshed), then Edit it to add at most 10 lines of next steps under its heading. `
      + `Findings go to ${del}; Write or Edit works on it. Push anything safe (plain git add, commit, push, status, diff and log). `
      + `End with "DONE: partial, handoff at ${w.record}". Everything else, including starting agents, stays blocked.`);
    const n = worker(fx, WRITER_NO_DELIVERABLE, { id: '2' });
    const b = reason(n.call('Agent', { description: 'x', prompt: 'y' })).replace(/\\/g, '/');
    assert.equal(b, `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. `
      + `The record is at ${n.record}: Read it again (it was refreshed), then Edit it to add at most 10 lines of next steps and findings under its heading. `
      + `Push anything safe (plain git add, commit, push, status, diff and log). End with "DONE: partial, handoff at ${n.record}". Everything else, including starting agents, stays blocked.`);
    const ro = worker(fx, READONLY, { id: '3' });
    const c = reason(ro.call('Agent', { description: 'x', prompt: 'y' })).replace(/\\/g, '/');
    assert.equal(c, `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. `
      + `The record is at ${ro.record}: Read it again (it was refreshed), then Edit it to add at most 10 lines of what is left under its heading. `
      + `Findings go to ${ro.dir}/widget-review.md; Write or Edit works on it. End with "DONE: partial, handoff at ${ro.record}". Everything else, including starting agents, stays blocked.`);
    // The opening words the designed-deny list and the record reader recognise.
    for (const t of [a, b, c]) {
      assert.equal(isDesignedDeny(t), true);
      const ev = createEvidence();
      ev.feed({ type: 'attachment', attachment: { type: 'hook_success', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: t } }) } });
      assert.equal(ev.own.size, 1, 'the evidence reader still finds "the record is at <path>"');
    }
  } finally { fx.cleanup(); }
});

test('the texts without a record: the old handoff-file wording, plus the deliverable when the brief has one', () => {
  const del = '/w/out/widget-detail.md';
  const oldWriter = `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. Finish: commit and push any work in progress to your branch (git add, commit, push, status, diff and log are allowed), write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}; Write, Edit and Read of a .md file whose name contains "handoff" are allowed), then end with "${HANDOFF_RETURN}". Everything else, including starting agents, stays blocked.`;
  assert.equal(denyText(155000, 150000, 'writer', null, false, null), oldWriter, 'nothing known: as before');
  assert.equal(denyText(155000, 150000, 'writer', null, false, null, { deliverable: del }), `${oldWriter} Your deliverable is ${del}: Write or Edit works on it.`);
  const oldRead = `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. Write what you have to a file with "handoff" in its name next to your detail file (<task>-handoff.md), or put it in your final reply, then end with "${HANDOFF_RETURN}". Allowed: Write, Edit or Read of a .md file whose name contains "handoff". Everything else, including starting agents, stays blocked.`;
  assert.equal(denyText(155000, 150000, 'readonly', null, false, null), oldRead);
  assert.equal(denyText(155000, 150000, 'readonly', null, false, null, { deliverable: del }), `${oldRead} Your deliverable is ${del}: Write or Edit works on it.`);
  // The end guard.
  assert.equal(endGuardText('writer', null), `[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: commit and push any work in progress to your branch, write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}), then end with "${HANDOFF_RETURN}".`);
  assert.equal(endGuardText('writer', null, del), `[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: commit and push any work in progress to your branch, write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}), then end with "${HANDOFF_RETURN}". Your deliverable is ${del}: Write or Edit works on it.`);
  assert.match(endGuardText('readonly', null, del), /Your deliverable is \/w\/out\/widget-detail\.md: Write or Edit works on it\.$/);
});

test('the notice and the end guard with a record: the tool is named, and the findings go to the deliverable or into the record', () => {
  const rec = '/w/out/widget-zzzzqqqq-auto-handoff.md';
  const del = '/w/out/widget-detail.md';
  const info = { ctx: 118000, hard: 150000, auto: rec };
  const head = '[agent-companion] Context at 118K, limit 150K: ';
  assert.equal(subagentNoticeText(['size'], 110000, 'writer', info), `${head}the record is at ${rec}; Read it, then Edit it to add at most 10 lines of next steps and findings under its heading, push anything safe, and return "DONE: partial, handoff at ${rec}".`);
  assert.equal(subagentNoticeText(['size'], 110000, 'writer', { ...info, deliverable: del }), `${head}first write ${del} (Write or Edit works on it), so your findings are in the file your brief names. Then the record is at ${rec}; Read it, then Edit it to add at most 10 lines of next steps under its heading. Push anything safe and return "DONE: partial, handoff at ${rec}".`);
  assert.equal(subagentNoticeText(['size'], 110000, 'readonly', info), `${head}the record is at ${rec}; Read it, then Edit it to add at most 10 lines of findings and what is left under its heading, and return "DONE: partial, handoff at ${rec}".`);
  assert.equal(subagentNoticeText(['size'], 110000, 'readonly', { ...info, deliverable: del }), `${head}first write ${del} (Write or Edit works on it), so your findings are in the file your brief names. Then the record is at ${rec}; Read it, then Edit it to add at most 10 lines of what is left under its heading. Return "DONE: partial, handoff at ${rec}".`);
  // Without a record, a known deliverable is named and Write or Edit is said to work on it.
  assert.match(subagentNoticeText(['size'], 110000, 'writer', { ctx: 118000, hard: 150000, deliverable: del }), /finish the current step, write \/w\/out\/widget-detail\.md first \(Write or Edit works on it\), then commit and push WIP.*end with "DONE: partial, handoff at <path>"\./);
  assert.match(subagentNoticeText(['size'], 110000, 'readonly', { ctx: 118000, hard: 150000, deliverable: del }), /write your findings so far to \/w\/out\/widget-detail\.md \(Write or Edit works on it\) and return them/);
  assert.equal(endGuardText('writer', rec), `[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: the record is at ${rec}; Read it, then Edit it to add at most 10 lines of next steps and findings under its heading, push anything safe, then end with "DONE: partial, handoff at ${rec}".`);
  assert.equal(endGuardText('writer', rec, del), `[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: the record is at ${rec}; Read it, then Edit it to add at most 10 lines of next steps under its heading and push anything safe. Findings go to ${del}; Write or Edit works on it. End with "DONE: partial, handoff at ${rec}".`);
  assert.equal(endGuardText('readonly', rec), `[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: the record is at ${rec}; Read it, then Edit it to add at most 10 lines of findings and what is left under its heading, then end with "DONE: partial, handoff at ${rec}".`);
  // Every text that asks for an append says Edit, and none says a bare "append" to a worker.
  for (const t of [subagentNoticeText(['size'], 110000, 'writer', info), subagentNoticeText(['size'], 110000, 'readonly', info), endGuardText('writer', rec), endGuardText('readonly', rec), denyText(155000, 150000, 'writer', null, false, rec), denyText(155000, 150000, 'readonly', null, false, rec)]) {
    assert.match(t, /\bEdit\b/);
    assert.doesNotMatch(t, /\bappend\b/);
    const ev = createEvidence();
    ev.feed({ type: 'attachment', attachment: { type: 'hook_success', stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: t } }) } });
    assert.equal(ev.own.size, 1, 'the record is still recognised in the text');
  }
  // Short: no more than about 190 characters longer than the old sentence for the record.
  const oldDeny = `[agent-companion] Context at 155K is past the hard limit of 150K: this call is blocked, and so is every call except the handoff. The record is at ${rec}: append at most 10 lines of next steps under its heading and push anything safe (git add, commit, push, status, diff and log are allowed), then end with "DONE: partial, handoff at ${rec}". Everything else, including starting agents, stays blocked.`;
  assert.ok(denyText(155000, 150000, 'writer', null, false, rec).length - oldDeny.length < 120);
  assert.ok(denyText(155000, 150000, 'writer', null, false, rec, { deliverable: del }).length - oldDeny.length < 200);
});

// --- The post-release hold: the same code, exactly as on origin/main --------------------------------------------------------------------------------
// The text as it was before 0.36.23 (copied from origin/main), compared with the new one for every combination.
function heldTextBefore(why, variant, auto) {
  const head = '[agent-companion] A post-release hold is on: work is paused and this call is blocked, and so is every call except the handoff. '
    + holdWaitText('subagent')
    + (why ? `Bash and PowerShell allow only plain git add/commit/push/status/diff/log; this command was refused: ${why}. ` : '');
  const rec = typeof auto === 'string' && auto && !/[\r\n`]/.test(auto) ? auto : '';
  if (rec) {
    return `${head}The record is at ${rec}: append at most 10 lines of next steps under its heading${variant === 'readonly' ? '' : ' and push anything safe (git add, commit, push, status, diff and log are allowed)'}, then end with "${HANDOFF_RETURN.replace('<path>', rec)}". Everything else, including starting agents, stays blocked.`;
  }
  if (variant === 'readonly') {
    return `${head}Write what you have to a file with "handoff" in its name next to your detail file (<task>-handoff.md), or put it in your final reply, then end with "${HANDOFF_RETURN}". Allowed: Write, Edit or Read of a .md file whose name contains "handoff". Everything else, including starting agents, stays blocked.`
    + ' If a push is refused because a pre-push gate runs through the shared queue (it is held too), commit, write the handoff file and say the push is pending.';
  }
  return `${head}Finish: commit and push any work in progress to your branch (git add, commit, push, status, diff and log are allowed), write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}; Write, Edit and Read of a .md file whose name contains "handoff" are allowed), then end with "${HANDOFF_RETURN}". Everything else, including starting agents, stays blocked.`;
}

test('the hold: every character of its text is as before, whatever the new arguments say', () => {
  for (const variant of ['writer', 'readonly']) {
    for (const why of [null, '"node" is not git']) {
      for (const auto of [null, '/w/out/widget-zzzzqqqq-auto-handoff.md']) {
        const expected = heldTextBefore(why, variant, auto);
        assert.equal(denyText(155000, 150000, variant, why, true, auto), expected, `${variant} ${why} ${auto}`);
        assert.equal(denyText(0, 150000, variant, why, true, auto, { deliverable: '/w/out/widget-detail.md', tool: 'Bash' }), expected, 'a deliverable changes nothing in the hold text');
      }
    }
  }
});

test('the hold: what passes and what is refused is as before, even with a record and a deliverable known', () => {
  const find = { record: () => '/w/out/widget-zzzzqqqq-auto-handoff.md', deliverable: () => '/w/out/widget-detail.md', platform: 'linux' };
  const cfg = { on: true, held: true, hard: 150000 };
  const cwd = tempRepo();
  const check = (tool, input) => hardCheck({ tool_name: tool, tool_input: input, cwd, agent_type: 'ac-sonnet-high', agent_id: 'a1', session_id: 's' }, { ctx: 10 }, cfg, find);
  // Passes, as before: git, and a handoff .md by Write, Edit, MultiEdit or Read.
  for (const [tool, input] of [['Bash', { command: 'git status' }], ['PowerShell', { command: 'git push' }], ['Write', { file_path: '/w/a-handoff.md' }], ['Read', { file_path: '/w/out/widget-zzzzqqqq-auto-handoff.md' }]]) {
    assert.equal(check(tool, input), null, `${tool} ${JSON.stringify(input)}`);
  }
  // Refused, as before: the three new passes are not passes during a hold, and the shell reason is the git one.
  const rec = '/w/out/widget-zzzzqqqq-auto-handoff.md';
  for (const [tool, input] of [['Grep', { pattern: 'x', path: rec }], ['Write', { file_path: '/w/out/widget-detail.md' }], ['Edit', { file_path: '/w/out/widget-detail.md' }], ['MultiEdit', { file_path: '/w/out/widget-detail.md' }], ['Read', { file_path: '/w/out/widget-detail.md' }]]) {
    const r = check(tool, input);
    assert.ok(r && r.held === true, `${tool} ${JSON.stringify(input)}`);
    assert.equal(r.why, null);
  }
  const sh = check('Bash', { command: `echo x >> ${rec}` });
  assert.ok(sh && sh.held === true);
  assert.equal(typeof sh.why, 'string');
  assert.doesNotMatch(sh.why, /handoff|record|deliverable/i);
  assert.equal(sh.row.limit, 'hold');
});

// --- The refreshed record keeps what the worker appended -----------------------------------------------------------------------------------------
test('the refresh at the first deny keeps lines a shell append put at the end of the record, in order, with the heading once', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const before = readFileSync(w.record, 'utf8');
    assert.ok(before.trimEnd().endsWith(NEXT_STEPS_HEADING), 'a fresh record ends at the heading');
    // An allowed shell append past the hard limit: no deny, so no refresh yet.
    const r1 = w.call('Bash', { command: `echo '- first: fix parser.mjs line 40' >> ${w.record}` });
    assert.equal(denied(r1), false);
    // What the shell does to the file (the hook never runs the command): echo and cat append at the end.
    appendFileSync(w.record, '- first: fix parser.mjs line 40\n');
    appendFileSync(w.record, '- second: rerun the parser tests\nand a continuation line\n');
    const deny = w.call('Bash', { command: 'ls' });
    assert.equal(denied(deny), true);
    const body = readFileSync(w.record, 'utf8');
    assert.equal(body.split(NEXT_STEPS_HEADING).length - 1, 1, 'one heading');
    const tail = body.slice(body.indexOf(NEXT_STEPS_HEADING) + NEXT_STEPS_HEADING.length);
    assert.equal(tail.trim(), '- first: fix parser.mjs line 40\n- second: rerun the parser tests\nand a continuation line');
    assert.match(body, /Context 155K/, 'the record was refreshed');
    // A second deny does not rewrite it again, and a further append lands after the kept lines.
    appendFileSync(w.record, '- third\n');
    w.call('Bash', { command: 'ls' });
    assert.match(readFileSync(w.record, 'utf8'), /continuation line\n- third\n$/);
  } finally { fx.cleanup(); }
});

// --- The deliverable by shell ----------------------------------------------------
test('Bash: a plain append to the deliverable passes; a different .md, the input plan and sed -i stay refused', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const del = `${w.dir}/widget-detail.md`;
    assert.equal(denied(w.call('Bash', { command: `echo 'finding one' >> ${del}` })), false);
    assert.equal(denied(w.call('Bash', { command: `cat >> ${del} <<'EOF'\nfinding two\nEOF` })), false);
    for (const command of [`echo x >> ${w.dir}/other-detail.md`, `echo x >> ${w.dir}/input-plan.md`, `sed -i s/a/b/ ${del}`, `cd ${w.dir} && echo x >> widget-detail.md`]) {
      assert.equal(denied(w.call('Bash', { command })), true, command);
    }
  } finally { fx.cleanup(); }
});

test('Bash: a plain read of the record or the deliverable passes; a read of another file does not', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const del = `${w.dir}/widget-detail.md`;
    for (const command of [`tail -n 20 ${w.record}`, `cat ${del}`, `wc -l ${del}`, `grep -n NEXT ${w.record}`, `sed -n 1,20p ${del}`]) {
      assert.equal(denied(w.call('Bash', { command })), false, command);
    }
    for (const command of [`cat ${w.dir}/input-plan.md`, `tail -n 20 src/app.mjs`, `cat ${del} | sh`]) assert.equal(denied(w.call('Bash', { command })), true, command);
  } finally { fx.cleanup(); }
});

test('the refusal of a command aimed at the deliverable gives the parser\'s reason', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const del = `${w.dir}/widget-detail.md`;
    const aimed = `sed -i s/a/b/ ${del}`;
    const parserWhy = shellHandoffCheck(aimed, { record: w.record, deliverable: del }, process.platform === 'win32' ? 'win32' : 'linux');
    assert.ok(parserWhy && !/is not git/.test(parserWhy), 'the parser names its own reason, not the git one');
    assert.ok(reason(w.call('Bash', { command: aimed })).includes(`this command was refused: ${parserWhy}.`));
  } finally { fx.cleanup(); }
});

test('denyText: "Read it again (it was refreshed)" only where the refresh happened, and the Bash rule says full path and mentions no cd', () => {
  const rec = '/w/out/gadget-1234-auto-handoff.md';
  const del = '/w/out/gadget-detail.md';
  const first = denyText(155000, 150000, 'writer', 'x', false, rec, { deliverable: del, tool: 'Bash', refreshed: true });
  const later = denyText(155000, 150000, 'writer', 'x', false, rec, { deliverable: del, tool: 'Bash', refreshed: false });
  const bare = denyText(155000, 150000, 'writer', 'x', false, rec, { deliverable: del, tool: 'Bash' });
  assert.match(first, /The record is at \S+: Read it again \(it was refreshed\), then Edit it to add/);
  for (const t of [later, bare]) {
    assert.match(t, /The record is at \S+: Read it, then Edit it to add/);
    assert.doesNotMatch(t, /refreshed/);
  }
  for (const t of [first, later]) {
    assert.match(t, /plain appends to or reads of the record or the deliverable by full path \(no sed -i, other file or other pipe\)/);
    assert.doesNotMatch(t, /no cd/);
  }
  const rOnly = denyText(155000, 150000, 'writer', 'x', false, rec, { deliverable: null, tool: 'Bash' });
  assert.match(rOnly, /plain appends to or reads of the record by full path \(no sed -i/);
});

test('handoffExtra: the deliverable a brief names as /c/... is passed back as C:/... and Write, Edit and Read take it in that spelling', () => {
  const find = { record: () => null, deliverable: () => briefDeliverable('Longer notes: /c/work/out/gadget-detail.md', 'win32'), platform: 'win32' };
  assert.equal(find.deliverable(), 'C:/work/out/gadget-detail.md');
  for (const tool of ['Write', 'Edit', 'Read']) assert.equal(handoffExtra({ tool_name: tool, tool_input: { file_path: 'C:/work/out/gadget-detail.md' } }, find), true, tool);
  assert.equal(handoffExtra({ tool_name: 'Write', tool_input: { file_path: 'C:\\work\\out\\gadget-detail.md' } }, find), true);
  assert.equal(handoffExtra({ tool_name: 'Write', tool_input: { file_path: 'C:/work/out/other-detail.md' } }, find), null);
  assert.equal(handoffExtra({ tool_name: 'Bash', tool_input: { command: "cat >> /c/work/out/gadget-detail.md <<'E'\nmore\nE" } }, find), true, 'the shell takes either spelling');
});

test('0.36.24 past the hard limit: a PowerShell command with curly quotes is denied, the same text in Bash is allowed', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, WRITER);
    const curly = `git commit -m 'a${String.fromCharCode(0x2019)}; Set-Content x y; ${String.fromCharCode(0x2018)}b'`;
    const ps = w.call('PowerShell', { command: curly });
    assert.equal(denied(ps), true);
    assert.match(reason(ps), /non-ASCII characters as quotes or spaces/);
    assert.equal(denied(w.call('Bash', { command: curly })), false);
    assert.equal(denied(w.call('PowerShell', { command: "git commit -m 'wip'" })), false);
  } finally { fx.cleanup(); }
});

test('a shell edit of the ordered file is refused, naming the file and Write or Edit', () => {
  const fx = makeFixture();
  try {
    const w = worker(fx, (dir) => `TYPE: bounded-feature\nROLE: writer\nRead ${dir}/Widget-setup-state.md first.\nAppend a "Stage B" section to ${dir}/Widget-setup-state.md.`);
    const del = `${w.dir}/Widget-setup-state.md`;
    const r = w.call('Bash', { command: `python -c "open('${del}','a').write('x')"` });
    assert.equal(denied(r), true);
    assert.ok(reason(r).includes(del), reason(r));
    assert.match(reason(r), /Write or Edit works on it/);
    assert.equal(denied(w.call('Edit', { file_path: del })), false);
  } finally { fx.cleanup(); }
});
