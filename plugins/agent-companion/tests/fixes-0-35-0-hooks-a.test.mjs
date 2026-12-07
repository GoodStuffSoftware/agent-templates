// 0.35.0 fix round, leg F2a: self_review_parity switch scope, window_check resolution, link-check case
// sensitivity, ladder_check one-row-per-problem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';

// --- 1. self_review_parity acts only on an injected protocol ---------------------------------

function spawnWith(parity, agent, prompt) {
  const f = makeFixture();
  try {
    const sid = 'sess-self-review'; // a session the default holdout does not hold out
    const env = {
      CLAUDE_PLUGIN_DATA: join(f.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
      CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50',
      CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off',
      ...(parity === null ? {} : { CLAUDE_PLUGIN_OPTION_SELF_REVIEW_PARITY: String(parity) }),
    };
    const projDir = join(f.dir, 'projects', 'proj');
    mkdirSync(projDir, { recursive: true });
    const transcript = join(projDir, `${sid}.jsonl`);
    writeFileSync(transcript, '');
    const res = runHook('hooks/spawn-guard.mjs', {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, cwd: f.dir, transcript_path: transcript,
      tool_input: { subagent_type: `agent-companion:${agent}`, run_in_background: false, prompt },
    }, { env });
    assert.equal(res.status, 0, res.stderr);
    const rows = readJsonl(join(f.stateDir, 'telemetry', 'spawns.jsonl'));
    return { prompt: res.json?.hookSpecificOutput?.updatedInput?.prompt ?? '', row: rows[rows.length - 1] || null };
  } finally { f.cleanup(); }
}

test('self_review_parity on a rung without the protocol: on = protocol and "spawn exactly one"; off = no protocol, lead reviews', () => {
  const brief = 'TYPE: bounded-feature\nadd the flag';
  for (const parity of [null, true]) {
    const r = spawnWith(parity, 'ac-sonnet-medium', brief);
    assert.equal(r.row.self_review_injected, true);
    assert.equal(r.row.self_review_expected, true);
    assert.match(r.prompt, /Self-review before you return/);
    assert.match(r.prompt, /spawn exactly one/);
  }
  const off = spawnWith(false, 'ac-sonnet-medium', brief);
  assert.equal(off.row.self_review_injected, false);
  assert.equal(off.row.self_review_expected, false, 'the writer has no protocol: the lead reviews');
  assert.doesNotMatch(off.prompt, /Self-review before you return/);
  assert.doesNotMatch(off.prompt, /spawn exactly one/, 'no writer-reviews-itself clause');
  assert.match(off.prompt, /You spawn no reviewer: the lead applies the review table/, 'the plain clause: the lead reviews');
});

test('self_review_parity on a rung that carries the protocol: no change, the reviewer-rung note stays', () => {
  const brief = 'TYPE: bounded-feature\nCONSEQUENCE: critical\ndo a thing';
  const NOTE = /agent-companion: reviewer rung for this brief/;
  for (const parity of [null, false]) {
    const r = spawnWith(parity, 'ac-sonnet-high', brief);
    assert.match(r.prompt, NOTE, `parity ${parity}`);
    assert.match(r.prompt, /subagent_type "agent-companion:ac-opus-xhigh"/, `parity ${parity}`);
    assert.equal(r.row.self_review_expected, true, `parity ${parity}`);
    assert.match(r.prompt, /spawn exactly one/, `parity ${parity}: the writer keeps its protocol clause`);
  }
});
