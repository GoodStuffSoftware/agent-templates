// 0.36.19 release-watch counting: a flag must not blame the release for what the release did not cause.
// 1 API-review relays leave the no-final-status count; 2 STATUS: FAIL, hand-off endings and a worker waiting on its own background job;
// 3 context-over-150k does not count workers the plugin's own stop ended; 4 an open flag keeps its release and window.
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
  tmp = mkdtempSync(join(tmpdir(), 'rwc-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');

const ts = (min) => new Date(T + HOUR + min * 60e3).toISOString();
// blocks: [{ text } | { bg: true } | { tool: 'Bash' }]; peak: input tokens of the first request.
function put(id, { blocks = [], peak = 1000, finished = true, atype = 'agent-companion:ac-sonnet-high', last = 5 } = {}) {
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

test('3 context-over-150k: builders ended by the plugin stop do not count; growth and workers past the stop still do', () => {
  for (let i = 0; i < 6; i++) { put(`s${i}`, { blocks: [{ text: 'STATUS: done' }], peak: 165000 }); limitRows(`s${i}`, [{ limit: 'soft', action: i % 2 ? 'return' : 'notice', limit_tokens: 160000 }]); }
  for (let i = 0; i < 4; i++) put(`n${i}`, { blocks: [{ text: 'STATUS: done' }], peak: 50000 });
  let ws = run();
  assert.equal(ws.over150kPct, 0); assert.equal(ws.over150kStopped, 6);
  // a higher first request: over 150K with no stop row
  put('big', { blocks: [{ text: 'STATUS: done' }], peak: 155000 });
  ws = run(); assert.equal(ws.over150kPct, +(100 / 11).toFixed(1));
  // a worker that ran past the stop (hard deny at 180K)
  put('past', { blocks: [{ text: 'STATUS: done' }], peak: 185000 }); limitRows('past', [{ limit: 'soft', action: 'return', limit_tokens: 160000 }, { limit: 'hard', action: 'deny', limit_tokens: 180000 }]);
  ws = run(); assert.equal(ws.over150kPct, +(200 / 12).toFixed(1));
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
