// 0.36.19 release-watch counting: a flag must not blame the release for what the release did not cause.
// 1 API-review relays leave the no-final-status count; 2 STATUS: FAIL, hand-off endings and a worker waiting on its own background job;
// 3 context-over-150k does not count workers the plugin's own stop ended; 4 an open flag keeps its release and window.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const NOW = T + 3 * HOUR;

let tmp; let state; let claude; let tel;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwc-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');

let T0 = T + HOUR; const ts = (min) => new Date(T0 + min * 60e3).toISOString();
// blocks: [{ text } | { bg: true } | { tool: 'Bash' }]; peak: input tokens of the first request.
function put(id, { blocks = [], peak = 1000, finished = true, atype = 'agent-companion:ac-sonnet-high', last = 5, t0 = T + HOUR } = {}) {
  T0 = t0;
  const sd = join(claude, 'projects', 'C--cnt', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const L = [{ type: 'user', timestamp: ts(0), message: { role: 'user', content: 'Do the invented task.' } }];
  blocks.forEach((b, i) => {
    const content = b.text != null ? [{ type: 'text', text: b.text }] : [{ type: 'tool_use', id: `${id}-t${i}`, name: b.tool || 'Bash', input: b.bg ? { command: 'x', run_in_background: true } : { command: 'x' } }];
    L.push({ type: 'assistant', timestamp: ts(i === blocks.length - 1 ? last : 1), requestId: `${id}-r${i}`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: i === 0 ? peak : 10, output_tokens: 5 }, content } });
  });
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: atype, finished }));
}
const run = () => W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 }).workers.since;
const limitRows = (id, rows) => writeFileSync(join(tel, 'handoff-limit.jsonl'), rows.map((r) => JSON.stringify({ at: new Date(T + 2 * HOUR).toISOString(), agent_id: id, ...r })).join('\n') + '\n', { flag: 'a' });

test('1 API-review relays leave the no-final-status count; a real worker with no status still counts', () => {
  put('r1', { blocks: [{ text: 'API review failed (too_large: 100 changed files over the 60 limit)' }], atype: 'agent-companion:ac-haiku' });
  put('r2', { blocks: [{ text: 'API review unavailable (no key)' }], atype: 'agent-companion:ac-haiku' });
  put('ok', { blocks: [{ text: 'STATUS: done' }] });
  let ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 0); assert.equal(ws.excluded.byType['api-relay'], 2);
  put('bad', { blocks: [{ text: 'I looked at it and here is what I think.' }] }); // really ended without a status
  ws = run();
  assert.equal(ws.noStatusFinished, 2); assert.equal(ws.noStatusPct, 50);
});

test('2 STATUS: FAIL and a hand-off ending are final statuses; waiting on a background job is not an ended worker, a real end still is', () => {
  put('f1', { blocks: [{ text: 'STATUS: FAIL (strict)\nthe gate failed' }] });
  put('f2', { blocks: [{ text: 'status: Failed' }] });
  put('h1', { blocks: [{ text: 'DONE: partial, handoff at C:/x/handoff.md' }] });
  let ws = run();
  assert.equal(ws.noStatusPct, 0); assert.equal(ws.noStatusFinished, 3);
  // waiting: last action is a background job, last record 5 minutes before the check
  put('w1', { blocks: [{ text: 'Queued the suite.' }, { bg: true }], last: 170 });
  ws = run();
  assert.equal(ws.noStatusPct, 0, 'a worker waiting for its own job is not missing a status'); assert.equal(ws.finished, 3);
  // really ended: a later plain call after the background job, or the wait is older than the grace
  put('e1', { blocks: [{ bg: true }, { tool: 'Read' }, { text: 'Done thinking, no status.' }], last: 170 });
  put('e2', { blocks: [{ bg: true }], last: 1 });
  ws = run();
  assert.equal(ws.noStatusFinished, 5); assert.equal(ws.noStatusPct, 40, 'e1 and e2 ended without a status');
});

const flagNames = () => W.evaluate(W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 })).metrics.filter((m) => m.status === 'flag').map((m) => m.name);
const BASE = T - 24 * HOUR;
// n workers per window; `big` of them over 150K (with a soft stop row at `limit` when given), `bad` of them reporting STATUS: FAIL.
function mix(tag, { n = 30, big = 0, bad = 0, limit = 0, base = false }) {
  for (let i = 0; i < n; i++) {
    const id = `${tag}${i}`;
    put(id, { blocks: [{ text: i < bad ? 'STATUS: FAIL' : 'STATUS: done' }], peak: i < big ? 165000 : 50000, t0: base ? BASE : T + HOUR });
    if (i < big && limit) limitRows(id, [{ limit: 'soft', action: 'notice', limit_tokens: limit }]);
  }
}

test('3 context-over-150k compares like with like, whatever the per-user limit: the same mix is quiet, more large workers flag', () => {
  // same mix before and after, the large ones stopped at a 160K line: counted in both windows, no flag
  mix('b', { big: 6, limit: 160000, base: true }); mix('s', { big: 6, limit: 160000 });
  let ws = run();
  assert.equal(ws.over150kPct, 20); assert.equal(ws.over150kStopped, 6);
  assert.ok(!flagNames().includes('context-over-150k'), 'same mix, no flag');
  // a release that brings more workers to a large context: flagged, with or without a stop row
  mix('x', { n: 30, big: 24, limit: 160000 });
  assert.ok(flagNames().includes('context-over-150k'), 'more large workers flag even when the plugin stopped them');
});

test('3b the shipped soft lines (under 150K) behave the same: the share counts the large workers', () => {
  mix('b', { big: 1, limit: 120000, base: true }); mix('s', { big: 12, limit: 120000 });
  assert.ok(flagNames().includes('context-over-150k'));
});

test('5 failed workers: STATUS FAIL is a metric of its own and flags when more of them fail; prose is not a status', () => {
  mix('b', { bad: 1, base: true }); mix('s', { bad: 1 });
  let ws = run(); assert.equal(ws.failedWorkers, 1); assert.equal(ws.failPct, +(100 / 30).toFixed(1));
  assert.ok(!flagNames().includes('worker-fail-share'), 'same mix, no flag');
  mix('f', { n: 30, bad: 10 });
  assert.ok(flagNames().includes('worker-fail-share'));
  // "exit status: failed" in prose is no STATUS line: the worker ended without a status
  put('prose', { blocks: [{ text: 'The command printed exit status: failed and I stopped.' }] });
  ws = run(); assert.equal(ws.noStatusPct, +(100 / 61).toFixed(1));
});

// 0.36.20: a plain line after the job is not a report (the worker may be waiting for the job): it counts once the wait has run out, or at once after other work. See release-watch-recount.test.mjs.
test('6 a worker that started a background job and then ended with a report without a status is counted as missing it', () => {
  put('rep', { blocks: [{ bg: true }, { tool: 'Read' }, { text: 'Here is my report, no status line.' }], last: 170 });
  put('rep2', { blocks: [{ bg: true }, { text: 'Here is my report, no status line.' }], last: 1 });
  const ws = run(); assert.equal(ws.noStatusPct, 100); assert.equal(ws.finished, 2);
});

test('7 a worker still waiting at one check is counted once, by the check it ends in', () => {
  const A = T + 2 * HOUR; const B = A + 3 * HOUR; // two checks: window [T, A], then [A, B]
  const chk = (nowMs, winFrom) => W.analyze({ T, nowMs, winFrom, telDir: tel, outageGapMinutes: 0 }).workers.since;
  // waits for its job at A, never woken: last record 10 minutes before A
  put('w', { blocks: [{ bg: true }], t0: A - 70 * 60e3, last: 60 });
  // finished with a status before A
  put('d', { blocks: [{ text: 'STATUS: done' }], t0: A - 50 * 60e3, last: 20 });
  const c1 = chk(A, T);
  // working at A (no record yet in the transcript as the first check saw it), ends with no status after A
  put('r', { blocks: [{ tool: 'Read' }, { text: 'Finished without a status.' }], t0: A - 30 * 60e3, last: 150 });
  const c2 = chk(B, A);
  assert.equal(c1.n, 2); assert.equal(c1.finished, 1, 'at A only the one with a status is final');
  assert.equal(c2.n, 0, 'nothing new started'); assert.equal(c2.finished, 2, 'the waiting one and the one that ended later are counted now, the finished one is not again');
  assert.equal(c2.noStatusPct, 100);
  const c3 = chk(B + 3 * HOUR, B);
  assert.equal(c3.finished, 0, 'and never a third time');
});

test('4b the top-level release, check and window of an open flag come from one check', () => {
  const win2 = { from: new Date(T + 2 * HOUR).toISOString(), to: new Date(T + 3 * HOUR).toISOString() };
  S.openFlag({ version: '1.0.17', T: new Date(T).toISOString(), chain: new Date(T).toISOString(), check: '+2h', flags: [{ name: 'no-final-status', value: 22.9 }], at: T + 2 * HOUR }); // an older flag without a window
  S.openFlag({ version: '1.0.18', T: new Date(T + HOUR).toISOString(), chain: new Date(T).toISOString(), check: '+1h', window: win2, flags: [{ name: 'context-over-150k', value: 33.3 }], at: T + 3 * HOUR });
  const f = S.readFlag();
  assert.equal(f.version, '1.0.17'); assert.equal(f.check, '+2h'); assert.equal(f.window, undefined, 'no window of another check');
  assert.deepEqual(f.flags.find((x) => x.name === 'context-over-150k').window, win2);
});


test('4 an open flag keeps the release, check and window it was measured on', () => {
  const win1 = { from: new Date(T).toISOString(), to: new Date(T + 2 * HOUR).toISOString() };
  const win2 = { from: new Date(T + 2 * HOUR).toISOString(), to: new Date(T + 3 * HOUR).toISOString() };
  S.openFlag({ version: '1.0.17', T: new Date(T).toISOString(), chain: new Date(T).toISOString(), check: '+2h', window: win1, flags: [{ name: 'no-final-status', value: 22.9 }], at: T + 2 * HOUR });
  S.openFlag({ version: '1.0.18', T: new Date(T + HOUR).toISOString(), chain: new Date(T).toISOString(), check: '+1h', window: win2, flags: [{ name: 'context-over-150k', value: 33.3 }], at: T + 3 * HOUR });
  const f = S.readFlag();
  const by = Object.fromEntries(f.flags.map((x) => [x.name, x]));
  assert.equal(by['no-final-status'].version, '1.0.17'); assert.deepEqual(by['no-final-status'].window, win1); assert.equal(by['no-final-status'].check, '+2h');
  assert.equal(by['context-over-150k'].version, '1.0.18'); assert.deepEqual(by['context-over-150k'].window, win2);
  // status shows each number under its own release
  writeFileSync(join(state, 'state', 'release-watch-run.json'), JSON.stringify({ v: 2, baseAnchor: T, status: 'watching', releases: [{ version: '1.0.17', T, due: [T + HOUR], done: [], status: 'watching' }, { version: '1.0.18', T: T + HOUR, due: [T + 2 * HOUR], done: [], status: 'watching' }] }));
  const d = W.statusData(T + 4 * HOUR);
  const v17 = d.versions.find((v) => v.version === '1.0.17'); const v18 = d.versions.find((v) => v.version === '1.0.18');
  assert.deepEqual(v17.flags.map((x) => x.kind), ['no-final-status']); assert.deepEqual(v18.flags.map((x) => x.kind), ['context-over-150k']);
  assert.match(v17.flags[0].detail, /window 2026-03-01T10:00Z to 2026-03-01T12:00Z/);
});

// ---- 0.36.19 review fixes: a worker carried into a later window is counted once ----
const chkAt = (nowMs, winFrom) => W.analyze({ T, nowMs, winFrom, telDir: tel, outageGapMinutes: 0 });

test('8 a worker that ended without a status at one check and was resumed later is counted once, by the check it ended in', () => {
  const A = T + 2 * HOUR; const B = A + 3 * HOUR;
  // ended with a report and no status before A (its last record 20 minutes before A)
  put('e', { blocks: [{ tool: 'Read' }, { text: 'Report, no status line.' }], t0: A - 100 * 60e3, last: 80 });
  const c1 = chkAt(A, T).workers.since;
  assert.equal(c1.finished, 1); assert.equal(c1.noStatusPct, 100);
  // woken after A, answers without a status again: the transcript now runs past A
  put('e', { blocks: [{ tool: 'Read' }, { text: 'Report, no status line.' }, { text: 'Answered again, still no status.' }], t0: A - 100 * 60e3, last: 150 });
  const c2 = chkAt(B, A).workers.since;
  assert.equal(c2.n, 0);
  assert.equal(c2.finished, 0, 'already counted at the first check');
});

test('8b a worker still working at one check is still carried into the check it ends in', () => {
  const A = T + 2 * HOUR; const B = A + 3 * HOUR;
  put('k', { blocks: [{ tool: 'Read' }, { text: 'Done, no status line.' }], t0: A - 30 * 60e3, last: 150 });
  const c2 = chkAt(B, A).workers.since;
  assert.equal(c2.finished, 1);
});

test('9 hook signatures of a carried worker belong to the window it started in, once', () => {
  const A = T + 2 * HOUR; const B = A + 3 * HOUR;
  put('h', { blocks: [{ tool: 'Read' }, { text: 'Finished without a status.' }], t0: A - 30 * 60e3, last: 150 });
  const sd = join(claude, 'projects', 'C--cnt', 'sess', 'subagents');
  const at = (min) => new Date(A - 30 * 60e3 + min * 60e3).toISOString();
  const rec = [
    { type: 'assistant', timestamp: at(2), requestId: 'h-x', message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'h-bash', name: 'Bash', input: { command: 'x' } }] } },
    { type: 'user', timestamp: at(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'h-bash', is_error: true, content: 'PreToolUse:Bash hook error: boom went the guard' }] } },
  ];
  // inserted before the final report so the worker still ends on its text
  const fp = join(sd, 'agent-h.jsonl'); const L = readFileSync(fp, 'utf8').split('\n');
  L.splice(L.length - 1, 0, ...rec.map((r) => JSON.stringify(r)));
  writeFileSync(fp, L.join('\n'));
  const c2 = chkAt(B, A);
  assert.equal(c2.workers.since.finished, 1, 'its status joins this window');
  assert.deepEqual(c2.hookSignatures.since, {}, 'its hook signatures stay with the window it started in');
});
