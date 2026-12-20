// 0.36.20 release-watch recount: four numbers that blamed a release for what it did not cause.
// 1 a worker waiting on a background job, and a worker that closes with "DONE:", are not "no final status";
// 2 every delegation denial is counted, over the hours in which a lead was really active; 3 the baselines of the context and cost warnings start after the last change of the limits;
// 4 each stored warning keeps the release and start of its own window.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const NOW = T + 3 * HOUR;

let tmp; let state; let claude; let tel;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwr-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const W = await import('../scripts/release-watch.mjs');

let T0 = T + HOUR; const ts = (min) => new Date(T0 + min * 60e3).toISOString();
// blocks: [{ text } | { bg: true } | { tool: 'Bash', input? }]; `last` = minutes after the start of the last record; t0 = start of the worker.
function put(id, { blocks = [], peak = 1000, finished = true, atype = 'agent-companion:ac-sonnet-high', last = 5, t0 = T + HOUR } = {}) {
  T0 = t0;
  const sd = join(claude, 'projects', 'C--rec', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const L = [{ type: 'user', timestamp: ts(0), message: { role: 'user', content: 'Do the invented task.' } }];
  blocks.forEach((b, i) => {
    if (b.bgResult || b.notice || b.monitorResult) { // the harness's answer to the call before ("running in background with ID"), or the completion notice of a job
      L.push(b.notice ? { type: 'attachment', timestamp: ts(i === blocks.length - 1 ? last : 1), attachment: { type: 'queued_command', prompt: `<task-notification>\n<task-id>${b.notice}</task-id>\n<status>completed</status>\n</task-notification>` } }
        : { type: 'user', timestamp: ts(1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-t${i - 1}`, content: b.monitorResult ? `Monitor started (task ${b.monitorResult}, expires in 10m unless the source ends first; you get one notice at expiry)` : `Command running in background with ID: ${b.bgResult}. Output is being written to: x` }] } });
      return;
    }
    const content = b.text != null ? [{ type: 'text', text: b.text }] : [{ type: 'tool_use', id: `${id}-t${i}`, name: b.tool || 'Bash', input: b.input || (b.bg ? { command: 'x', run_in_background: true } : { command: 'x' }) }];
    L.push({ type: 'assistant', timestamp: ts(i === blocks.length - 1 ? last : 1), requestId: `${id}-r${i}`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: i === 0 ? peak : 10, output_tokens: 10 }, content } });
  });
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: atype, finished }));
}
const run = () => W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 }).workers.since;
const metric = (name) => W.evaluate(W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 })).metrics.find((m) => m.name === name);

test('1a a worker that wrote "waiting for the job" after starting a background job is waiting, not a worker with no final status', () => {
  put('w1', { blocks: [{ bg: true }, { text: 'Queued the suite. I am waiting for its completion notice before reporting.' }], last: 170 });
  put('w2', { blocks: [{ bg: true }, { text: '' }], last: 170 });
  put('ok', { blocks: [{ text: 'STATUS: done' }] });
  const ws = run();
  assert.equal(ws.noStatusPct, 0, 'a waiting worker is not a finished one without a status');
  assert.equal(ws.finished, 1, 'only the worker that reported is finished; the two waiting ones are still running');
});

test('1a3 a job started with the Monitor tool is an open background job too, until its notice comes', () => {
  put('m', { blocks: [{ tool: 'Monitor' }, { monitorResult: 'mon1' }, { tool: 'Read' }, { text: 'Waiting for the monitor.' }], last: 170 });
  put('mn', { blocks: [{ tool: 'Monitor' }, { monitorResult: 'mon2' }, { notice: 'mon2' }, { tool: 'Read' }, { text: 'Looked at it, here is what I think.' }], last: 170 });
  const ws = run();
  assert.equal(ws.noStatusFinished, 1, 'the one with an open monitor is still waiting'); assert.equal(ws.noStatusPct, 100, 'the one whose monitor reported and then ended in prose has no status');
});

test('1b a waiting worker whose wait has run out, or that went on working and then closed in plain prose, still counts as no final status', () => {
  put('old', { blocks: [{ bg: true }, { text: 'Waiting for the suite.' }], last: 1 }); // last record two hours before the check: nobody woke it
  put('prose', { blocks: [{ bg: true }, { tool: 'Read' }, { text: 'Looked at it, here is what I think.' }], last: 170 });
  put('plain', { blocks: [{ text: 'Looked at it, here is what I think.' }], last: 170 });
  const ws = run();
  assert.equal(ws.noStatusFinished, 3); assert.equal(ws.noStatusPct, 100);
});

test('1c a report with a status after the wait ends it: a STATUS line, a tagged first line, and the handback all count', () => {
  put('s', { blocks: [{ bg: true }, { text: 'Waiting.' }, { text: 'STATUS: partial\nthe suite failed' }], last: 170 });
  put('t', { blocks: [{ bg: true }, { text: 'DONE: the suite passed.' }], last: 170 });
  put('h', { blocks: [{ bg: true }, { tool: 'SubagentHandback' }], last: 170 });
  const ws = run();
  assert.equal(ws.noStatusFinished, 3); assert.equal(ws.noStatusPct, 33.3, 'only the handback with no text has no status');
});

test('1a2 a job started earlier (the harness moved the command to the background) keeps the worker waiting through other calls and an interim line, until its notice comes', () => {
  put('e', { blocks: [{ tool: 'Bash' }, { bgResult: 'b1' }, { tool: 'Write' }, { text: 'Waiting for the queued run.' }], last: 170 });
  put('n', { blocks: [{ tool: 'Bash' }, { bgResult: 'b2' }, { notice: 'b2' }, { tool: 'Read' }, { text: 'Looked at it, here is what I think.' }], last: 170 }); // notice came: no longer waiting
  const ws = run();
  assert.equal(ws.noStatusFinished, 1, 'the one with an open job is still running'); assert.equal(ws.noStatusPct, 100, 'the one whose job reported and then ended without a status is not waiting');
});

test('1d a closing line "DONE: ..." is done, "BLOCKED: ..." is blocked; "DONE: partial, handoff at" stays a hand-off; prose lower down is not a tag', () => {
  put('d1', { blocks: [{ text: 'DONE: the fix is pushed to the branch. RISK: low.' }] });
  put('d2', { blocks: [{ text: '**DONE:** the plan is written.\nFiles: x.md' }] });
  put('b1', { blocks: [{ text: 'BLOCKED: no credentials for the staging host.' }] });
  put('q1', { blocks: [{ text: 'QUESTION: which of the two layouts?' }] });
  put('h1', { blocks: [{ tool: 'Write', input: { file_path: 'C:/x/task-handoff.md', content: 'notes' } }, { text: 'DONE: partial, handoff at C:/x/task-handoff.md' }] }); // the worker wrote the file itself (the planned count needs that)
  put('p1', { blocks: [{ text: 'Looked at it.\nDONE: not at the start of the report' }] });
  const ws = run();
  assert.equal(ws.noStatusFinished, 6); assert.equal(ws.noStatusPct, 16.7, 'only the prose one has no status');
  assert.equal(ws.blockedPct, 33.3, 'BLOCKED and QUESTION are blocked');
  assert.equal(ws.plannedHandoffs, 1, 'the hand-off ending is still partial and planned');
});

test('1e a real problem of this kind still raises the warning: many workers that end with no status', () => {
  for (let i = 0; i < 30; i++) put(`n${i}`, { blocks: [{ text: i < 10 ? 'Looked at it, here is what I think.' : 'STATUS: done' }] });
  const m = metric('no-final-status');
  assert.equal(m.status, 'flag'); assert.equal(m.value, 33.3);
});

test('1f the same workers waiting on a background job raise nothing', () => {
  for (let i = 0; i < 30; i++) put(`n${i}`, { blocks: i < 10 ? [{ bg: true }, { text: 'Waiting for the suite.' }] : [{ text: 'STATUS: done' }], last: 170 });
  const m = metric('no-final-status');
  assert.notEqual(m.status, 'flag'); assert.equal(m.value, 0);
});

// ---- 2 delegation denials: every denial over the hours a lead was active ----
const DAY = 24 * HOUR;
const putRows = (name, rows) => writeFileSync(join(tel, name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const iso = (ms) => new Date(ms).toISOString();
const delegationMetric = (nowMs = T + 4 * HOUR) => W.evaluate(W.analyze({ T, nowMs, telDir: tel, outageGapMinutes: 0 })).metrics.find((m) => m.name === 'guard:delegation/deny');
// A lead that starts one worker in each of `hours` clock hours from `from`, with `perHour` delegation denials in each of them.
const leadRows = (id, from, hours, perHour) => {
  const sp = []; const dn = [];
  for (let h = 0; h < hours; h++) {
    sp.push({ at: iso(from + h * HOUR + 60e3), session_id: id });
    for (let k = 0; k < perHour; k++) dn.push({ at: iso(from + h * HOUR + 2000 + k * 1000), guard: 'delegation', outcome: 'deny', session_id: id });
  }
  return { sp, dn };
};
// Denials of one session (a lead that starts no worker as well as one that does), `n` in a row from `at`.
const outsider = (id, at, n) => Array.from({ length: n }, (_, k) => ({ at: iso(at + k * 1000), guard: 'delegation', outcome: 'deny', session_id: id }));
// Rows that show a lead working on its own thread: a prompt (git-brief session injection) or a Bash call of the lead itself (bash-exit, caller_is_subagent false) in each of `hours` clock hours.
const promptRows = (id, from, hours) => Array.from({ length: hours }, (_, h) => ({ at: iso(from + h * HOUR + 30e3), session_id: id, event: 'inject-session' }));
const bashRows = (id, from, hours, sub = false) => Array.from({ length: hours }, (_, h) => ({ at: iso(from + h * HOUR + 40e3), session_id: id, caller_is_subagent: sub, ...(sub ? { agent_id: 'w1' } : {}) }));
// The baseline of these tests: lead L0, a spawn, a denial and a prompt in each of 24 hours a week before the release (one denial per lead-hour).
const baseSet = () => { const b = leadRows('L0', T - 7 * DAY, 24, 1); return { sp: b.sp, dn: b.dn, pr: promptRows('L0', T - 7 * DAY, 24) }; };

test('2a delegation: a lead that starts no worker and is denied often raises the warning', () => {
  const b = baseSet(); const s = leadRows('A', T, 4, 1);
  putRows('spawns.jsonl', [...b.sp, ...s.sp]);
  putRows('denials.jsonl', [...b.dn, ...s.dn, ...[0, 1, 2, 3].flatMap((h) => outsider('X', T + h * HOUR + 5000, 4))]);
  putRows('git-brief.jsonl', [...b.pr, ...promptRows('A', T, 4), ...promptRows('X', T, 4)]);
  const m = delegationMetric();
  assert.equal(m.events, 20, 'every denial counts, those of X too'); assert.equal(m.base, 1);
  assert.equal(m.value, 2.5, '20 denials over 8 lead-hours (A and X, four hours each)'); assert.equal(m.status, 'flag');
  assert.match(m.detail, /8 lead-hours, 24 before/);
});

test('2b delegation: quiet active hours are in the denominator, so one denied hour of a lead that worked many is not a stop rate of that hour', () => {
  const b = baseSet();
  putRows('spawns.jsonl', b.sp);
  putRows('denials.jsonl', [...b.dn, ...outsider('Q', T + 2 * HOUR + 5000, 12)]);
  putRows('git-brief.jsonl', [...b.pr, ...promptRows('Q', T, 1)]);
  putRows('bash-exit.jsonl', [...bashRows('L0', T - 7 * DAY, 24), ...bashRows('Q', T, 8)]);
  const m = delegationMetric(T + 8 * HOUR);
  assert.equal(m.events, 12); assert.equal(m.value, 1.5, '12 denials over the 8 hours Q was active'); assert.notEqual(m.status, 'flag', 'counting only the denied hour would read 12 per lead-hour');
  assert.match(m.detail, /8 lead-hours/);
  putRows('bash-exit.jsonl', [...bashRows('L0', T - 7 * DAY, 24)]); putRows('git-brief.jsonl', [...b.pr]);
  const bare = delegationMetric(T + 8 * HOUR); assert.equal(bare.value, 12, 'with no log of the lead working, the one denied hour is the only hour');
});

test('2c a real problem still raises the warning: the leads that delegate get stopped more per lead-hour', () => {
  const b = leadRows('L0', T - 7 * DAY, 24, 1); const s = leadRows('A', T, 4, 4);
  putRows('spawns.jsonl', [...b.sp, ...s.sp]); putRows('denials.jsonl', [...b.dn, ...s.dn]);
  const m = delegationMetric(); assert.equal(m.value, 4); assert.equal(m.status, 'flag');
});

test('2d delegation: a denial in an hour its session started no worker counts, and the hour is a lead-hour', () => {
  const b = baseSet(); const s = leadRows('A', T, 4, 1);
  putRows('spawns.jsonl', [...b.sp, ...s.sp]); putRows('git-brief.jsonl', b.pr);
  putRows('denials.jsonl', [...b.dn, ...s.dn, ...outsider('A', T + 4 * HOUR + 30 * 60e3, 6)]);
  const m = delegationMetric(T + 6 * HOUR); assert.equal(m.events, 10); assert.match(m.detail, /5 lead-hours, 24 before/, 'hour 4 of A holds only its denials: it still counts');
});

test('2e delegation: a Bash call of a worker is no sign of the lead working; a Bash call of the lead is', () => {
  const b = baseSet();
  putRows('spawns.jsonl', b.sp); putRows('git-brief.jsonl', b.pr);
  putRows('denials.jsonl', [...b.dn, ...outsider('A', T + 5000, 3)]);
  putRows('bash-exit.jsonl', [...bashRows('L0', T - 7 * DAY, 24), ...bashRows('A', T, 3, true)]);
  assert.match(delegationMetric(T + 4 * HOUR).detail, /1 lead-hours, 24 before/, 'the workers\' Bash calls add no hour');
  putRows('bash-exit.jsonl', [...bashRows('L0', T - 7 * DAY, 24), ...bashRows('A', T, 3)]);
  assert.match(delegationMetric(T + 4 * HOUR).detail, /3 lead-hours, 24 before/);
});

test('2f delegation: an activity log that starts after the baseline is left out of both sides, and the detail says so', () => {
  const b = baseSet(); const s = leadRows('A', T, 4, 1);
  putRows('spawns.jsonl', [...b.sp, ...s.sp]); putRows('denials.jsonl', [...b.dn, ...s.dn]);
  putRows('git-brief.jsonl', promptRows('A', T, 4));
  const m = delegationMetric(); assert.match(m.detail, /4 lead-hours, 24 before/); assert.match(m.detail, /only hours with a denial or a spawn count/);
});

const NL = '\n';
// ---- 3 a reviewer's closing line "VERDICT: PASS|FIX" is a final status ----
test('3a a report that starts with VERDICT: (a reviewer: PASS, FIX or any other verdict word) is a finished worker with a status; prose lower down is not a tag', () => {
  put('v1', { blocks: [{ text: ['VERDICT: PASS', 'No findings.'].join(NL) }] });
  put('v2', { blocks: [{ text: ['**VERDICT: FIX**', 'One blocker: the count is off.'].join(NL) }] });
  put('v3', { blocks: [{ text: ['VERDICT: BLOCK', 'The change breaks the install.'].join(NL) }] });
  put('v4', { blocks: [{ text: 'Looked at it.\nVERDICT: PASS lower down is not the first line' }] });
  const ws = run();
  assert.equal(ws.noStatusFinished, 4); assert.equal(ws.noStatusPct, 25, 'only the one with the verdict lower down has no status');
  assert.equal(ws.blockedPct, 0, 'a verdict of BLOCK is a finished review, not a blocked reviewer');
});

test('3b a woken reviewer that waited on a job and then closed with VERDICT: ends the wait', () => {
  put('w', { blocks: [{ bg: true }, { text: ['VERDICT: FIX', 'One should-fix.'].join(NL) }], last: 170 });
  const ws = run(); assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 0);
});

test('3c a real problem still raises the warning: many workers that end in plain prose', () => {
  for (let i = 0; i < 30; i++) put(`n${i}`, { blocks: [{ text: i < 10 ? 'Looked at it, the verdict is that it is fine.' : 'VERDICT: PASS' }] });
  const m = metric('no-final-status'); assert.equal(m.status, 'flag'); assert.equal(m.value, 33.3);
});

// 0.36.22: a command that went to the background has no exit; its row (background: true) is neither a pass nor a failure in the bash-exit count.
test('4a bash-exit counts leave out rows of commands that went to the background', () => {
  const row = (k, extra) => ({ at: iso(T + HOUR + k * 1000), session_id: 'S', caller_is_subagent: true, agent_id: 'w1', exit: 0, failed: false, ...extra });
  const rows = [row(1), row(2), row(3, { exit: 1, failed: true }), row(4, { exit: null, background: true }), row(5, { exit: null, background: true })];
  putRows('bash-exit.jsonl', rows);
  const out = W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 });
  assert.equal(out.bashExit.since.n, 3, 'the two background rows are not counted');
  assert.equal(out.bashExit.since.failPct, 33.3);
});
