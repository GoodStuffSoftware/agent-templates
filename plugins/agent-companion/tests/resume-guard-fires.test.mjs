// resume_guard can fire: drives the real hook with the layout the app uses today,
// <projectDir>/<sessionId>.jsonl for the main transcript and
// <projectDir>/<sessionId>/subagents/agent-<id>.{jsonl,meta.json} for workers.
// (The older tests build subagents/ beside the main transcript; that layout
// never occurs in a current app, so they could not catch a guard that never fires.)
// Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runHook } from './helpers.mjs';

function line(ts) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(ts).toISOString(),
    message: { usage: {
      input_tokens: 10, cache_read_input_tokens: 100000, cache_creation_input_tokens: 100000,
      cache_creation: { ephemeral_5m_input_tokens: 100000, ephemeral_1h_input_tokens: 0 },
    } },
  });
}

// Returns the main transcript path; one worker "builder" (id abc123) last active at lastTs.
function layout(root, lastTs) {
  const projectDir = join(root, 'proj');
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const sub = join(projectDir, sessionId, 'subagents');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'agent-abc123.jsonl'), `${line(lastTs)}\n`);
  writeFileSync(join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'general-purpose', name: 'builder', model: 'sonnet' }));
  const main = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(main, '{}\n');
  return main;
}

function send(main, to) {
  return runHook('hooks/resume-guard.mjs', {
    session_id: 'sid-1', transcript_path: main, tool_name: 'SendMessage',
    tool_input: { to, message: 'hi', summary: 's' },
  });
}

function scenario(lastAgoMs, to) {
  const { cleanup } = makeFixture();
  const root = mkdtempSync(join(tmpdir(), 'ac-rgf-'));
  try {
    const res = send(layout(root, Date.now() - lastAgoMs), to);
    assert.equal(res.status, 0);
    return res.json && res.json.systemMessage ? res.json.systemMessage : null;
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}

const COLD = 20 * 60 * 1000;
const WARM = 60 * 1000;

test('cold worker, by name: warns', () => {
  const msg = scenario(COLD, 'builder');
  assert.ok(msg && /resume guard/.test(msg), 'expected the resume warning');
});

test('cold worker, by agent id: warns', () => {
  assert.ok(scenario(COLD, 'abc123'));
});

test('warm worker: silent', () => {
  assert.equal(scenario(WARM, 'builder'), null);
});

test('another session (local_...): silent', () => {
  assert.equal(scenario(COLD, 'local_9f8e7d6c-0000-1111-2222-333344445555'), null);
});

test('unknown target: silent', () => {
  assert.equal(scenario(COLD, 'nobody'), null);
});
