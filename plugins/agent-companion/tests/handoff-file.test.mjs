// 0.36.21: a handoff counts as written when the report names the file and the file changed during the worker's run (hooks/lib/handoff-file.mjs,
// stored at SubagentStop in handoff-file.jsonl), or the transcript shows the write. Temporary folders only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';
import { declaredHandoffPath, createEvidence } from '../hooks/lib/handoff-final.mjs';
import { localPath, changedDuringRun, handoffFileRow, transcriptStartMs } from '../hooks/lib/handoff-file.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const NOW = T + 3 * HOUR;
const H = '/w/tmp/task-handoff.md';

let tmp; let state; let claude; let tel;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hf-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk');
});
const W = await import('../scripts/release-watch.mjs');

const ts = (min) => new Date(T + HOUR + min * 60e3).toISOString();
// One worker: an optional shell command (tool: 'Bash' | 'PowerShell'), then a final report.
function put(id, { cmd = null, tool = 'Bash', calls = null, report }) {
  const sd = join(claude, 'projects', 'C--hf', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const L = [{ type: 'user', timestamp: ts(0), message: { role: 'user', content: 'Do the invented task.' } }];
  let i = 0;
  const list = calls || (cmd ? [{ name: tool, input: { command: cmd } }] : []);
  list.forEach((c, k) => {
    L.push({ type: 'assistant', timestamp: ts(1), requestId: `${id}-a${k}`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: 1000, output_tokens: 10 }, content: [{ type: 'tool_use', id: `${id}-t${k}`, name: c.name, input: c.input }] } });
    L.push({ type: 'user', timestamp: ts(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-t${k}`, content: 'ok' }] } });
    i = 1;
  });
  L.push({ type: 'assistant', timestamp: ts(5), requestId: `${id}-b`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: 1000 + i, output_tokens: 10 }, content: [{ type: 'text', text: report }] } });
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-high', finished: true }));
}
const proofRow = (id, over = {}) => writeFileSync(join(tel, 'handoff-file.jsonl'), JSON.stringify({ at: ts(6), session_id: 's', agent_id: id, path: H, changed: true, ...over }) + '\n', { flag: 'a' });
const run = () => W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 }).workers.since;
const REPORT = `STATUS: partial\nHandoff: ${H}`;
const PY = `python -c "p='${H}'; f=open(p,'a'); f.write('state'); f.close()"`;

test('written by an inline Python program: partial before, planned once the stop-time check found the file changed', () => {
  put('py', { cmd: PY, report: REPORT });
  assert.equal(run().plannedHandoffs, 0, 'the transcript patterns do not know this write');
  proofRow('py');
  assert.equal(run().plannedHandoffs, 1);
});

test('written by a script of its own: the stored proof counts', () => {
  put('sc', { calls: [{ name: 'Write', input: { file_path: '/w/tmp/make.mjs', content: `import fs from 'fs'; fs.appendFileSync(process.argv[2] + '/task-handoff.md', 'state')` } }, { name: 'Bash', input: { command: 'node /w/tmp/make.mjs /w/tmp' } }], report: `STATUS: partial\nDONE: partial, handoff at ${H}` });
  proofRow('sc');
  assert.equal(run().plannedHandoffs, 1);
});

test('written by PowerShell: counts as today, with no stored row', () => {
  put('ps', { tool: 'PowerShell', cmd: `Add-Content -Path '${H}' -Value 'state'`, report: REPORT });
  assert.equal(run().plannedHandoffs, 1);
});

test('named but not written: a row that says unchanged, a row for another file, or no row, stays partial', () => {
  put('nw1', { cmd: PY, report: REPORT }); proofRow('nw1', { changed: false });
  put('nw2', { cmd: PY, report: REPORT }); proofRow('nw2', { path: '/w/tmp/other-handoff.md' });
  put('nw3', { cmd: 'ls', report: REPORT });
  assert.equal(run().plannedHandoffs, 0);
});

test('work left after the report undoes the proof; a worker that stopped with work left and wrote no handoff stays partial', () => {
  put('wl', { cmd: PY, report: 'STATUS: partial\nthe parser is half done, next step is the tests' });
  proofRow('wl');
  assert.equal(run().plannedHandoffs, 0, 'no handoff line in the report');
});

test('no path named: nothing to check', () => {
  assert.equal(declaredHandoffPath('STATUS: partial\nthe notes are in the usual place'), null);
  assert.equal(declaredHandoffPath('STATUS: done\nHandoff: /w/x-handoff.md'), null, 'a done report names none');
  assert.equal(declaredHandoffPath('STATUS: partial\nsee /w/x-handoff.md for context'), null, 'a path only mentioned in the text is not declared');
  assert.equal(handoffFileRow({ agent_id: 'a' }, null, join(tmp, 'none.jsonl')), null);
});

test('declared path: exact words and the Handoff label, last line wins, backticks and spaces', () => {
  assert.equal(declaredHandoffPath(`DONE: partial, handoff at ${H}`), H);
  assert.equal(declaredHandoffPath(`STATUS: partial\nHandoff at \`C:\\a b\\x-handoff.md\``), 'C:\\a b\\x-handoff.md');
  assert.equal(declaredHandoffPath(`STATUS: partial\nHandoff: /a/one.md\nHandoff: /a/two.md`), '/a/two.md');
});

test('path spellings: ~, /c/x and C:\\x on Windows; relative against cwd; C:\\x names nothing elsewhere', () => {
  const win = { platform: 'win32', home: 'D:\\prof' };
  assert.equal(localPath('C:\\x\\h.md', 'D:\\cwd', win), 'C:\\x\\h.md');
  assert.equal(localPath('C:/x/h.md', 'D:\\cwd', win), 'C:\\x\\h.md');
  assert.equal(localPath('/c/x/h.md', 'D:\\cwd', win), 'C:\\x\\h.md');
  assert.equal(localPath('~/x/h.md', 'D:\\cwd', win), 'D:\\prof\\x\\h.md');
  assert.equal(localPath('notes/h.md', 'D:\\cwd', win), 'D:\\cwd\\notes\\h.md');
  const nix = { platform: 'linux', home: '/srv/h' };
  assert.equal(localPath('~/x/h.md', '/cwd', nix), '/srv/h/x/h.md');
  assert.equal(localPath('/c/x/h.md', '/cwd', nix), '/c/x/h.md');
  assert.equal(localPath('notes/h.md', '/cwd', nix), '/cwd/notes/h.md');
  assert.equal(localPath('C:\\x\\h.md', '/cwd', nix), '/cwd/C:\\x\\h.md', 'a Windows path is never a file here');
});

test('window: written before the run, during it, a little after its end, and changed again later', () => {
  const f = join(tmp, 'x-handoff.md'); writeFileSync(f, 'a');
  const at = (ms) => utimesSync(f, new Date(ms), new Date(ms));
  const start = T; const end = T + 10 * 60e3;
  at(start - 60e3); assert.equal(changedDuringRun(f, start, end).changed, false, 'before the run');
  at(start + 60e3); assert.equal(changedDuringRun(f, start, end).changed, true, 'during');
  at(end + 2000); assert.equal(changedDuringRun(f, start, end).changed, true, 'a moment after the end');
  at(end + 3600e3); assert.equal(changedDuringRun(f, start, end).changed, false, 'changed again after the run');
  assert.equal(changedDuringRun(join(tmp, 'gone.md'), start, end), null, 'deleted or never written');
});

test('the stored row: from the transcript start, with the file found or not', () => {
  const tr = join(tmp, 'agent-a.jsonl'); const f = join(tmp, 'x-handoff.md'); writeFileSync(f, 'a');
  writeFileSync(tr, JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - 60e3).toISOString(), message: { content: 'brief' } }) + '\n');
  assert.ok(transcriptStartMs(tr) > 0);
  const p = { agent_id: 'a', session_id: 's', agent_type: 't', cwd: tmp };
  const row = handoffFileRow(p, f, tr);
  assert.equal(row.found, true); assert.equal(row.changed, true); assert.equal(row.path, f);
  const gone = handoffFileRow(p, join(tmp, 'gone-handoff.md'), tr);
  assert.equal(gone.found, false); assert.equal(gone.changed, false);
  assert.equal(handoffFileRow(p, f, join(tmp, 'missing.jsonl')), null, 'no start, no row');
});

test('the plugin\'s own automatic record proves nothing until the file is changed after the plugin wrote it', () => {
  const f = join(tmp, 'job-worker-auto-handoff.md'); writeFileSync(f, 'record');
  const now = Date.now();
  assert.equal(changedDuringRun(f, now - 60e3, now + 1000).changed, false, 'just written by the plugin');
  const later = new Date(now + 30e3); utimesSync(f, later, later);
  assert.equal(changedDuringRun(f, now - 60e3, now + 60e3).changed, true, 'the worker appended later');
});

test('the same rule for every declared file: a stored proof counts only when a work call of the worker names the file', () => {
  for (const [name, A] of [['plain', H], ['auto', '/w/tmp/job-worker-auto-handoff.md']]) {
    const rep = `STATUS: partial\nHandoff: ${A}`;
    const base = A.split('/').pop();
    put(`${name}-py`, { cmd: `python -c "open('${A}','a').write('next')"`, report: rep });
    put(`${name}-node`, { cmd: `node -e "require('fs').appendFileSync('${base}','x')"`, report: rep });
    put(`${name}-win`, { cmd: `cd /w/tmp && python -c "open(r'C:\\w\\tmp\\${base}','a')"`, report: rep });
    put(`${name}-look`, { cmd: `tail -n 5 ${A}; cat ${A}; ls -l ${A}; grep x ${A}; stat ${A}; wc -l ${A}; test -f ${A}; sed -n 1,5p ${A}`, report: rep });
    put(`${name}-read`, { calls: [{ name: 'Read', input: { file_path: A } }], report: rep });
    put(`${name}-other`, { cmd: 'ls', report: rep }); // another worker changed the shared file during the run
    for (const k of ['py', 'node', 'win', 'look', 'read', 'other']) proofRow(`${name}-${k}`, { path: A });
  }
  assert.equal(run().plannedHandoffs, 6, 'python, node and the other spelling, for both kinds of file');
});

test('a failed write call, an Agent prompt and a long unbroken run prove nothing; a UNC path is not stat-ed', () => {
  const rep = `STATUS: partial\nHandoff: ${H}`;
  put('fl', { cmd: PY, report: rep });
  const f = join(claude, 'projects', 'C--hf', 'sess', 'subagents', 'agent-fl.jsonl');
  const lines = readFileSync(f, 'utf8').split('\n').map((l) => JSON.parse(l));
  lines[2].message.content[0].is_error = true; lines[2].message.content[0].content = 'Permission denied';
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n'));
  put('ag', { calls: [{ name: 'Agent', input: { prompt: `write ${H}` } }], report: rep });
  for (const id of ['fl', 'ag']) proofRow(id);
  assert.equal(run().plannedHandoffs, 0);
  const ev = createEvidence();
  const t0 = Date.now();
  ev.feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'node a.mjs ' + 'a'.repeat(200000) } }] } });
  assert.ok(ev.touched.size === 0 && Date.now() - t0 < 1000);
  assert.equal(handoffFileRow({ agent_id: 'a' }, '//host/share/x-handoff.md', join(tmp, 'none.jsonl')), null);
});
