import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { judgeNotice, workerTranscriptPath, defaultReadTail } from '../hooks/lib/notice-hold.mjs';

const NOTE = 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.';
const LEAD_WIN = 'C:\\proj\\sessions\\lead-1.jsonl';
const LEAD_POSIX = '/srv/app/lead-1.jsonl';

function notice({ id = 'aaa111', name = 'Job', status = 'completed', summary, note = NOTE, result = 'WAITING FOR JOB' } = {}) {
  const sum = summary ?? `Agent "${name}" is waiting on its own background work`;
  return `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<output-file>C:\\t\\${id}.output</output-file>\n<status>${status}</status>\n<summary>${sum}</summary>\n${note === null ? '' : `<note>${note}</note>\n`}<result>${result}</result>\n<usage><subagent_tokens>10</subagent_tokens><tool_uses>1</tool_uses></usage>\n</task-notification>`;
}

const row = (o) => JSON.stringify(o);
const launch = (tid, cmd = 'sleep 40', name = 'Bash') => row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: tid, name, input: { command: cmd, run_in_background: true } }] } });
const launched = (tid, bg) => row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tid, content: `Command running in background with ID: ${bg}. Output is being written to: C:\\t\\${bg}.output.` }] } });
const ending = (bg, status = 'completed') => row({ type: 'user', message: { content: `<task-notification>\n<task-id>${bg}</task-id>\n<tool-use-id>t</tool-use-id>\n<output-file>x</output-file>\n<status>${status}</status>\n<summary>Background command "x" completed</summary>\n</task-notification>` } });
const queueEnding = (bg, status = 'completed') => row({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${bg}</task-id>\n<output-file>x</output-file>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>` });
const text = (t) => row({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
const blob = () => row({ type: 'api-request-blob', message: { content: [{ type: 'text', text: '<task-notification><task-id>b1</task-id><status>completed</status><summary>x</summary>' }] } });

const RUNNING = [launch('tu1'), launched('tu1', 'b1'), text('WAITING FOR JOB')].join('\n') + '\n';

function reader(files, calls = []) {
  return (p, max) => {
    calls.push(p);
    const f = files[p];
    if (f === undefined) return null;
    return typeof f === 'string' ? { text: f, whole: true } : f;
  };
}
const workerPath = (lead, id) => workerTranscriptPath(lead, id);

function judge(prompt, files, lead = LEAD_WIN) {
  return judgeNotice({ prompt, transcriptPath: lead, readTail: reader(files) });
}
const filesFor = (ids, text = RUNNING, lead = LEAD_WIN) => Object.fromEntries(ids.map((i) => [workerPath(lead, i), text]));

test('holds a paused notice whose launch has no ending', () => {
  const r = judge(notice(), filesFor(['aaa111']));
  assert.equal(r.hold, true);
  assert.equal(r.kind, 'paused');
  assert.equal(r.why, 'paused-running');
  assert.deepEqual(r.agents, [{ id: 'aaa111', name: 'Job' }]);
});

test('early exit: no paused summary never touches the disk', () => {
  const calls = [];
  const finished = notice({ summary: 'Agent "Job" finished' });
  for (const p of ['typed by hand', finished, '', undefined]) {
    const r = judgeNotice({ prompt: p, transcriptPath: LEAD_WIN, readTail: reader({}, calls) });
    assert.equal(r.hold, false);
    assert.equal(r.why, 'not-paused');
    assert.equal(r.kind, null);
  }
  assert.equal(calls.length, 0);
});

test('each hold condition failing alone lets the notice through', () => {
  const files = filesFor(['aaa111']);
  const cases = [
    ['status', notice({ status: 'failed' })],
    ['failure-words', notice({ note: `${NOTE} The agent was killed.` })],
    ['contract-tag', notice({ result: 'BLOCKED: need a key' })],
    ['format', notice({ note: null })],
    ['format', notice({ note: 'Something else entirely.' })],
    ['operator-text', `please look\n${notice()}`],
    ['operator-text', `${notice()}\nthanks`],
    ['other-notice', `${notice()}\n${notice({ id: 'bbb', summary: 'Agent "X" finished' })}`],
  ];
  for (const [why, prompt] of cases) {
    const r = judge(prompt, files);
    assert.equal(r.hold, false, why);
    assert.equal(r.why, why, why);
  }
});

test('failure words in the summary are caught, an agent name with such a word is not', () => {
  const files = filesFor(['aaa111']);
  assert.equal(judge(notice({ summary: 'Agent "Job" is waiting on its own background work and timed out' }), files).why, 'other-notice');
  assert.equal(judge(notice({ name: 'killed-fix-failure' }), files).hold, true);
});

test('contract tags: start of line or result, bold, after STATUS:, DONE too', () => {
  const files = filesFor(['aaa111']);
  const blocked = ['QUESTION: which?', 'text\nFINDING: x', '**BLOCKED:** no access', 'STATUS: DONE: all', 'a\n- DONE: done', 'ok\n**QUESTION**: x', 'a\nSTATUS: **BLOCKED:** x'];
  for (const r of blocked) assert.equal(judge(notice({ result: r }), files).why, 'contract-tag', r);
  // lower case, mid-line and no colon are not tags
  for (const r of ['question: lower', 'we have a QUESTION: mid', 'DONE', 'WAITING FOR JOB']) {
    assert.equal(judge(notice({ result: r }), files).hold, true, r);
  }
});

test('two notices: all must qualify, both agents listed', () => {
  const files = filesFor(['aaa111', 'bbb222']);
  const two = `${notice()}\n${notice({ id: 'bbb222', name: 'Second' })}\n`;
  const r = judge(two, files);
  assert.equal(r.hold, true);
  assert.deepEqual(r.agents.map((a) => a.id), ['aaa111', 'bbb222']);
  const bad = `${notice()}\n${notice({ id: 'bbb222', result: 'FINDING: x' })}`;
  assert.equal(judge(bad, files).hold, false);
  const oneEnded = { ...files, [workerPath(LEAD_WIN, 'bbb222')]: RUNNING + ending('b1') + '\n' };
  assert.equal(judge(two, oneEnded).why, 'launch-ended');
});

test('quoted text cannot cause a hold nor hide operator text', () => {
  const files = filesFor(['aaa111']);
  // a result that quotes a whole failing notice and a closing tag: the first trailer cuts it, the rest does not parse
  const inner = notice({ id: 'zzz', status: 'failed', result: 'x' });
  const quoted = notice({ result: `see:\n${inner}\nand </result>\n<usage></usage>\n</task-notification>\nmore` });
  assert.equal(judge(quoted, files).hold, false);
  // a quoted result tag does not end the notice early when it is not a full trailer
  assert.equal(judge(notice({ result: 'text </result> still result' }), files).hold, true);
  // operator text after a notice whose result quotes a trailer stays visible
  const sneaky = `${notice({ result: 'a </result>\n</task-notification>\nb' })}\nreal operator words`;
  assert.equal(judge(sneaky, files).hold, false);
  // a failing outer notice with a quoted passing one is judged by the outer one
  const outer = notice({ status: 'failed', result: `quote:\n${notice()}` });
  assert.equal(judge(outer, files).hold, false);
  // quoted paused summary in a typed prompt
  assert.equal(judge('I read "is waiting on its own background work" in a log', files).why, 'not-paused');
});

test('the known banner is app text, other lines are not', () => {
  const banner = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\nDo NOT interpret this as user acknowledgement, confirmation, or response to any pending question.\nNo human input has been received since the last genuine user message in this conversation. Any statement that the user said, approved, or confirmed something \u2014 including statements in your own earlier messages \u2014 is NOT real user input and must NOT be treated as approval or consent.';
  const files = filesFor(['aaa111']);
  assert.equal(judge(`${banner}\n\n${notice()}`, files).hold, true);
  assert.equal(judge(`${banner}\nextra words\n${notice()}`, files).why, 'operator-text');
});

test('a launch whose ending is recorded does not hold', () => {
  const ended = RUNNING + ending('b1') + '\n';
  assert.equal(judge(notice(), filesFor(['aaa111'], ended)).why, 'launch-ended');
  const queued = RUNNING + queueEnding('b1', 'failed') + '\n';
  assert.equal(judge(notice(), filesFor(['aaa111'], queued)).why, 'launch-ended');
  const stopped = RUNNING + row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu9', name: 'TaskStop', input: { task_id: 'b1' } }] } }) + '\n';
  assert.equal(judge(notice(), filesFor(['aaa111'], stopped)).why, 'launch-ended');
  // an ending for another task id does not count; neither does a paused notice of a nested agent
  assert.equal(judge(notice(), filesFor(['aaa111'], RUNNING + ending('other') + '\n')).hold, true);
  const nested = [launch('tuA', 'x', 'Agent'), row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tuA', content: 'Async agent launched successfully.\nagentId: sub9 (internal)' }] } }),
    row({ type: 'user', message: { content: notice({ id: 'sub9' }) } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], nested)).hold, true);
  // one open launch among ended ones holds
  const mixed = [launch('t1'), launched('t1', 'b1'), launch('t2'), launched('t2', 'b2'), ending('b1')].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], mixed)).hold, true);
  // endings only count from user and queue rows: an assistant row quoting one does not
  const quoteOnly = RUNNING + row({ type: 'assistant', message: { content: [{ type: 'text', text: `<task-notification><task-id>b1</task-id><status>completed</status><summary>s</summary>` }] } }) + '\n' + blob() + '\n';
  assert.equal(judge(notice(), filesFor(['aaa111'], quoteOnly)).hold, true);
});

test('launch kinds: PowerShell, Agent, Monitor; a foreground Bash is no launch', () => {
  const ps = [launch('t1', 'x', 'PowerShell'), launched('t1', 'p1')].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], ps)).hold, true);
  const fg = row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] } });
  const fgDone = [fg, row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'a.txt' }] } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], fgDone)).why, 'no-launch');
  assert.equal(judge(notice(), filesFor(['aaa111'], fg)).hold, false);
  const mon = [row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: 'Monitor', input: { command: 'x' } }] } }),
    row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: 'Monitor started (task ID: mon77).' }] } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], mon)).hold, true);
  const noId = [launch('t1'), row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'started somehow' }] } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], noId)).why, 'launch-id');
});

test('cut-off, missing and odd files let the notice through', () => {
  const id = workerPath(LEAD_WIN, 'aaa111');
  assert.equal(judge(notice(), {}).why, 'worker-unreadable');
  // tail starts after the launch: cannot see it
  assert.equal(judge(notice(), { [id]: { text: text('only text') + '\n', whole: false } }).why, 'launch-unseen');
  // whole file without any launch
  assert.equal(judge(notice(), { [id]: { text: text('only text') + '\n', whole: true } }).why, 'no-launch');
  // a broken row in the middle
  const broken = `${launch('tu1')}\n{"type":"user","message":{"content":[\n${launched('tu1', 'b1')}\n`;
  assert.equal(judge(notice(), filesFor(['aaa111'], broken)).why, 'worker-parse');
  // a last row still being written is ignored
  const partial = `${RUNNING.trimEnd()}\n{"type":"assistant","message":{"con`;
  assert.equal(judge(notice(), filesFor(['aaa111'], partial)).hold, true);
  // reader throws
  const r = judgeNotice({ prompt: notice(), transcriptPath: LEAD_WIN, readTail: () => { throw new Error('x'); } });
  assert.equal(r.hold, false);
  assert.equal(r.why, 'worker-unreadable');
  // no transcript path
  assert.equal(judgeNotice({ prompt: notice(), readTail: reader({}) }).why, 'no-transcript');
  assert.equal(judgeNotice({ prompt: notice(), transcriptPath: 'nofolder.jsonl', readTail: reader({}) }).why, 'no-transcript');
});

test('worker path: Windows and POSIX, bad ids refused', () => {
  assert.equal(workerTranscriptPath(LEAD_WIN, 'aaa111'), 'C:\\proj\\sessions\\lead-1\\subagents\\agent-aaa111.jsonl');
  assert.equal(workerTranscriptPath(LEAD_POSIX, 'aaa111'), '/srv/app/lead-1/subagents/agent-aaa111.jsonl');
  assert.equal(workerTranscriptPath(LEAD_POSIX, '../x'), null);
  assert.equal(workerTranscriptPath('/a/b/notjsonl.txt', 'x'), null);
  const calls = [];
  const r = judgeNotice({ prompt: notice(), transcriptPath: LEAD_POSIX, readTail: reader({ [workerTranscriptPath(LEAD_POSIX, 'aaa111')]: RUNNING }, calls) });
  assert.equal(r.hold, true);
  assert.ok(calls.includes('/srv/app/lead-1/subagents/agent-aaa111.jsonl'));
  assert.equal(judge(notice({ id: '../../evil' }), {}).why, 'format');
});

test('contextTokens comes from the last assistant row of the lead tail', () => {
  const u = (i, r, c) => row({ type: 'assistant', message: { usage: { input_tokens: i, cache_read_input_tokens: r, cache_creation_input_tokens: c, output_tokens: 9 }, content: [] } });
  const lead = `${u(1, 2, 3)}\n${u(10, 200, 3000)}\n${row({ type: 'user', message: { content: 'x' } })}\n`;
  const files = { ...filesFor(['aaa111']), [LEAD_WIN]: lead };
  assert.equal(judge(notice(), files).contextTokens, 3210);
  assert.equal(judge(notice({ status: 'failed' }), files).contextTokens, 3210);
  assert.equal(judge(notice(), filesFor(['aaa111'])).contextTokens, null);
  assert.equal(judge(notice(), filesFor(['aaa111'])).hold, true);
});

test('defaultReadTail reads a bounded tail cut to whole lines and returns null when missing', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'nh-'));
  try {
    const f = join(d, 't.jsonl');
    writeFileSync(f, 'aaaaaaaa\nbbbb\ncccc\n');
    assert.deepEqual(defaultReadTail(f, 1000), { text: 'aaaaaaaa\nbbbb\ncccc\n', whole: true });
    assert.deepEqual(defaultReadTail(f, 8), { text: 'cccc\n', whole: false });
    assert.equal(defaultReadTail(join(d, 'nope.jsonl'), 10), null);
    // end to end with the real reader on a temp layout
    const lead = join(d, 'lead.jsonl');
    writeFileSync(lead, '');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(d, 'lead', 'subagents'), { recursive: true });
    writeFileSync(join(d, 'lead', 'subagents', 'agent-aaa111.jsonl'), RUNNING);
    assert.equal(judgeNotice({ prompt: notice(), transcriptPath: lead }).hold, true);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('report headers (STATUS, VERDICT, BLOCKERS, RISK) in any case after STATUS: let a final report through', () => {
  const files = filesFor(['aaa111']);
  for (const r of ['STATUS: done\n\nAll merged.', 'STATUS: partial. Handoff at x', 'ok\nVERDICT: FIX', 'x\nBLOCKERS\n- none'.replace('BLOCKERS\n', 'BLOCKERS:\n'), 'text\nRISK: low']) {
    assert.equal(judge(notice({ result: r }), files).why, 'contract-tag', r);
  }
  assert.equal(judge(notice({ result: 'The status: waiting' }), files).hold, true);
});

test('formats seen in real notices: worktree block after usage, auto-backgrounded command, Monitor started (task id)', () => {
  const wt = notice().replace('</task-notification>', '<worktree><worktreePath>C:\\w\\x</worktreePath><worktreeBranch>b</worktreeBranch></worktree>\n</task-notification>');
  assert.equal(judge(wt, filesFor(['aaa111'])).hold, true);
  const auto = [row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'PowerShell', input: { command: 'npx vitest run' } }] } }),
    row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'Command was moved to the background (ID: bu3dc7hix) after running for 180s. Output is being written to: C:\\t\\bu3dc7hix.output' }] } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], auto)).hold, true);
  const autoEnded = `${auto}\n${ending('bu3dc7hix')}`;
  assert.equal(judge(notice(), filesFor(['aaa111'], autoEnded)).why, 'launch-ended');
  const mon = [row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: 'Monitor', input: { command: 'x' } }] } }),
    row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: 'Monitor started (task box40lolr, expires in 30m unless the source ends first).' }] } })].join('\n');
  assert.equal(judge(notice(), filesFor(['aaa111'], mon)).hold, true);
});

test('contract tags: CHANGE, ANSWER, CLOUD-TEST, and tags behind markdown or with a short bracket', async () => {
  const files = filesFor(['aaa111']);
  const { TAGS } = await import('../hooks/lib/coordinator-gate.mjs');
  const { CONTRACT_TAGS } = await import('../hooks/lib/notice-hold.mjs');
  assert.deepEqual([...CONTRACT_TAGS], [...TAGS]);
  const blocked = ['CHANGE: x', 'a\nANSWER: yes', 'CLOUD-TEST: ok', '## BLOCKED', 'x\n### **QUESTION**\nwhich?', '1. QUESTION: which?', 'a\n2) DONE: x', '- 1. **BLOCKED:** x',
    'QUESTION (for lead): which?', 'a\n**BLOCKED [urgent]**: x', '> ## CHANGE: x'];
  for (const r of blocked) assert.equal(judge(notice({ result: r }), files).why, 'contract-tag', r);
  for (const r of ['## Notes on DONE items', 'a note: QUESTION', '1. waiting for the job', 'QUESTION (a very long bracket that is more than forty characters long): x'.replace('QUESTION', 'question')]) {
    assert.equal(judge(notice({ result: r }), files).hold, true, r);
  }
});

test('an ending recorded as an attachment row (queued_command) counts as an ending', () => {
  const att = (bg, status = 'completed') => row({ type: 'attachment', attachment: { type: 'queued_command', prompt: `<task-notification>\n<task-id>${bg}</task-id>\n<output-file>x</output-file>\n<status>${status}</status>\n<summary>Background command "x" completed</summary>\n</task-notification>`, origin: { kind: 'task-notification' } } });
  assert.equal(judge(notice(), filesFor(['aaa111'], `${RUNNING}${att('b1')}\n`)).why, 'launch-ended');
  assert.equal(judge(notice(), filesFor(['aaa111'], `${RUNNING}${att('zzz')}\n`)).hold, true, 'another task id');
  assert.equal(judge(notice(), filesFor(['aaa111'], `${RUNNING}${att('b1', 'running')}\n`)).hold, true, 'not a terminal status');
  const other = row({ type: 'attachment', attachment: { type: 'hook_success', content: '<task-notification><task-id>b1</task-id><status>completed</status><summary>x</summary>' } });
  assert.equal(judge(notice(), filesFor(['aaa111'], `${RUNNING}${other}\n`)).hold, true, 'only queued_command attachments count');
});

test('the judge returns the notices it split, the result whole even when it quotes trailer tags', () => {
  const quote = 'before </result><usage><X>1</X></usage></task-notification> AFTER TEXT';
  const r = judge(notice({ result: ` ${quote} ` }), filesFor(['aaa111']));
  assert.equal(r.hold, true);
  assert.deepEqual(r.notices, [{ id: 'aaa111', name: 'Job', result: quote }]);
  const wt = notice().replace('</task-notification>', '<worktree><worktreePath>C:\\w\\x</worktreePath><worktreeBranch>b</worktreeBranch></worktree>\n</task-notification>');
  assert.deepEqual(judge(wt, filesFor(['aaa111'])).notices, [{ id: 'aaa111', name: 'Job', result: 'WAITING FOR JOB' }]);
  const two = judge(notice({ id: 'aaa111', result: 'ONE' }) + '\n' + notice({ id: 'bbb222', name: 'Other', result: 'TWO' }), filesFor(['aaa111', 'bbb222']));
  assert.deepEqual(two.notices.map((n) => [n.id, n.name, n.result]), [['aaa111', 'Job', 'ONE'], ['bbb222', 'Other', 'TWO']]);
});

test('landing words let the notice through, done, planned or negated; push, paths and code spans do not count', () => {
  const files = filesFor(['aaa111']);
  const through = [
    'merge', 'It merges after tests', 'Merged to the branch', 'merging soon', 'land', 'it lands', 'landed', 'landing next',
    'deploy', 'deploys at noon', 'deployed', 'deploying', 'release', 'releases', 'released', 'releasing',
    'go live', 'it goes live', 'going live', 'went live', 'go-live tomorrow', 'live on the site', 'MERGED',
    'Nothing is deployed yet', 'Will merge once green.', 'waiting (merged)',
  ];
  for (const r of through) {
    const j = judge(notice({ result: `WAITING FOR JOB, ${r}` }), files);
    assert.equal(j.hold, false, r);
    assert.equal(j.why, 'landing-words', r);
  }
  const held = [
    'pushed', 'push to origin', 'pushing', 'file release/1.2 is checked', 'job pre-merge-tests runs', 'see deploy.sh',
    'merge_base is set', '`merged` and `deploy now` in code', 'src/land/x.mjs', 'C:\\proj\\release\\1.2', 'olive', 'delivered', 'relive', 'unmerged',
  ];
  for (const r of held) {
    const j = judge(notice({ result: `WAITING FOR JOB, ${r}` }), files);
    assert.equal(j.hold, true, r);
  }
  // a contract tag keeps its own reason
  assert.equal(judge(notice({ result: 'BLOCKED: merged' }), files).why, 'contract-tag');
});
