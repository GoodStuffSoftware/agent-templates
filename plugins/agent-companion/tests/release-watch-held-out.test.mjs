// 0.36.21 release-watch: a worker with no final status leaves the count only when it never got the reporting contract (brevity.jsonl, contract_on false)
// AND its session is held out of brevity (holdout.jsonl). Either fact alone keeps it counted. Also: an earlier handoff line is kept, and "API review note:" is a relay.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const NOW = T + 3 * HOUR;
const at = (min) => new Date(T + HOUR + min * 60e3).toISOString();

let tmp; let state; let claude; let tel;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwh-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const W = await import('../scripts/release-watch.mjs');

// A finished worker with the given texts (in order) in session `sess`.
function put(id, sess, texts, atype = 'agent-companion:ac-sonnet-high') {
  const sd = join(claude, 'projects', 'C--held', sess, 'subagents'); mkdirSync(sd, { recursive: true });
  const L = [{ type: 'user', timestamp: at(0), message: { role: 'user', content: 'Do the invented task.' } }];
  texts.forEach((t, i) => L.push({ type: 'assistant', timestamp: at(1 + i), requestId: `${id}-r${i}`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 5 }, content: [{ type: 'text', text: t }] } }));
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: atype, finished: true }));
}
const contract = (id, sess, on) => writeFileSync(join(tel, 'brevity.jsonl'), JSON.stringify({ v: 2, at: at(5), session_id: sess, agent_id: id, agent_type: '', event: 'report', report_chars: 10, contract_on: on, contract_source: 'option', gated: false }) + '\n', { flag: 'a' });
const holdout = (sess) => writeFileSync(join(tel, 'holdout.jsonl'), JSON.stringify({ v: 2, rev: 2, at: at(-30), session_id: sess, project: 'p', feature: 'brevity', arm: 'holdout', base: 'true', mode: 'false' }) + '\n', { flag: 'a' });
const run = () => W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 }).workers.since;

test('1 held out of brevity and no contract: left out of the no-final-status count and named apart', () => {
  holdout('held'); put('a1', 'held', ['I looked and here is what I think.']); contract('a1', 'held', false);
  put('ok', 'norm', ['STATUS: done']); contract('ok', 'norm', true);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 0); assert.equal(ws.brevityHeldOut, 1);
});

test('2 held out of brevity but the contract was injected: still counted (a held-out session whose worker got the contract)', () => {
  holdout('held'); put('a2', 'held', ['No status here.']); contract('a2', 'held', true);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 100); assert.equal(ws.brevityHeldOut, 0);
});

test('3 no contract in a session that is not held out: still counted (a broken injection raises the flag)', () => {
  holdout('other'); put('a3', 'norm', ['No status here.']); contract('a3', 'norm', false);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 100); assert.equal(ws.brevityHeldOut, 0);
});

test('4 neither held out nor without the contract: counted', () => {
  put('a4', 'norm', ['No status here.']); contract('a4', 'norm', true);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 100); assert.equal(ws.brevityHeldOut, 0);
});

test('4b held out and no record of the contract at all: counted (an unknown is not a proof)', () => {
  holdout('held'); put('a5', 'held', ['No status here.']);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.noStatusPct, 100);
});

test('5 a handoff line in an earlier report is kept when a later wake-up writes plain text', () => {
  put('d1', 'norm', ['DONE: partial, handoff at C:/x/handoff.md', 'Thanks, noted.']); contract('d1', 'norm', true);
  const ws = run();
  assert.equal(ws.noStatusPct, 0); assert.equal(ws.noStatusFinished, 1);
});

test('6 "API review note:" is an API relay and leaves the count', () => {
  put('n1', 'norm', ['API review note: nothing to review.'], 'agent-companion:ac-haiku'); contract('n1', 'norm', true);
  put('ok', 'norm', ['STATUS: done']); contract('ok', 'norm', true);
  const ws = run();
  assert.equal(ws.noStatusFinished, 1); assert.equal(ws.excluded.byType['api-relay'], 1);
});
