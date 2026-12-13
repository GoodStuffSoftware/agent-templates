// Gates 1-3 on hooks/spawn-guard.mjs: spawn SHAPE (foreground/background,
// teammate/subagent, shared-tree/isolated), orthogonal to the existing
// model-TIER checks (fit/warrant/premium-cap) covered elsewhere.
//
// Real-corpus baseline these gates were sized against
// (~/.claude/agent-companion/telemetry/spawns.jsonl, 196 rows carrying
// run_in_background): 148 main-session-foreground (raw Gate 1 applicable),
// 19 of those haiku-tier (exempt), 8 name+isolation (Gate 2), 52
// unnamed-and-unisolated (Gate 3).

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';

function baseEnv(dir) {
  return { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') };
}

test('gate1 (foreground guard): fix is the default (0.31.36): a plain main-session spawn that left the flag out is backgrounded silently', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-warn',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', name: 'isolate-from-gate3',
        prompt: 'do a bounded task',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
    assert.equal(res.status, 0, `exited ${res.status}: ${res.stderr}`);
    assert.equal(decisionOf(res.json), 'proceed');
    assert.doesNotMatch(res.json?.systemMessage || '', /FOREGROUND/);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.run_in_background, true);

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_mode, 'fix');
    assert.equal(row.gate1_applicable, true);
    assert.equal(row.gate1_exempt, false);
    assert.equal(row.gate1_action, 'fix');
    assert.ok(row.silent_fixes.includes('background_set'));
  } finally {
    cleanup();
  }
});

test('gate1: resolved haiku-tier model is exempt (cheapest known tier)', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-exempt',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'claude-haiku-4-5', name: 'isolate-from-gate3',
        prompt: 'quick lookup',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
    assert.equal(res.status, 0);
    assert.equal(decisionOf(res.json), 'proceed');
    // The legacy claude-haiku-4-5 id takes no effort parameter (reference entry), so there is no rule-1 note either; the exemption is about the FOREGROUND gate.
    assert.equal(res.json?.systemMessage, undefined, 'an exempt haiku-tier spawn must add no gate1 message');

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_applicable, true);
    assert.equal(row.gate1_exempt, true);
    assert.equal(row.gate1_action, 'none');
  } finally {
    cleanup();
  }
});

test('rule 1 effort note: the haiku alias draws it, the legacy claude-haiku-4-5 id (no effort parameter) does not', () => {
  const noteFor = (model, sid) => {
    const { dir, cleanup } = makeFixture();
    try {
      const res = runHook('hooks/spawn-guard.mjs', {
        session_id: sid, agent_type: 'main', cwd: dir,
        tool_input: { subagent_type: 'general-purpose', model, name: 'isolate-from-gate3', prompt: 'quick lookup' },
      }, { env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_PROJECT_EFFORT_FILL: 'off' } });
      assert.equal(res.status, 0);
      return res.json?.systemMessage || '';
    } finally { cleanup(); }
  };
  assert.match(noteFor('haiku', 'sess-n2-alias'), /SPAWNING RULE 1/);
  assert.doesNotMatch(noteFor('claude-haiku-4-5', 'sess-n2-legacy'), /SPAWNING RULE 1|effort/i);
});

test('gate1: run_in_background true is not applicable', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-bg',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', name: 'x', run_in_background: true,
        prompt: 'backgrounded work',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.json?.systemMessage || '', /FOREGROUND/);

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_applicable, false);
    assert.equal(row.gate1_action, 'none');
  } finally {
    cleanup();
  }
});

test('gate1: caller is itself a subagent is not applicable, regardless of run_in_background', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-subcaller',
      agent_type: 'subagent',
      agent_id: 'agent-caller-1',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'x', prompt: 'nested spawn' },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.json?.systemMessage || '', /FOREGROUND/);

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.caller_is_subagent, true);
    assert.equal(row.gate1_applicable, false);
    assert.equal(row.gate1_action, 'none');
  } finally {
    cleanup();
  }
});

test('gate1: mode "off" disables the gate even for an applicable, non-exempt spawn', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-off',
      agent_type: 'main',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'x', prompt: 'do the thing' },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'off' },
    });
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.json?.systemMessage || '', /FOREGROUND/);

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_mode, 'off');
    assert.equal(row.gate1_applicable, true);
    assert.equal(row.gate1_action, 'none');
  } finally {
    cleanup();
  }
});

test('gate1: mode "block" denies an unjustified foreground spawn and records guard "foreground"', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-block-deny',
      agent_type: 'main',
      tool_name: 'Agent',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'x', prompt: 'do the thing, no justification' },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'block' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(res.json?.hookSpecificOutput?.permissionDecisionReason || '', /FOREGROUND:/);

    // Telemetry row is still written before the deny, same as fit/warrant/cap.
    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_action, 'block');

    const denials = readJsonl(join(stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(denials.length, 1);
    assert.equal(denials[0].guard, 'foreground');
    assert.equal(denials[0].outcome, 'deny');
  } finally {
    cleanup();
  }
});

test('gate1: mode "block" allows a spawn whose brief carries a FOREGROUND justification', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g1-block-justified',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', name: 'x',
        prompt: 'FOREGROUND: need this before the lead can continue\ndo the thing',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'block' },
    });
    assert.equal(res.status, 0);
    assert.equal(decisionOf(res.json), 'proceed');

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate1_action, 'none');

    const denials = readJsonl(join(stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(denials.length, 0);
  } finally {
    cleanup();
  }
});

test('gate2 (telemetry only since 0.31.7): name+isolation records gate2_fired but sends NO lead-facing message and changes no decision', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g2-fire',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', name: 'probe-agent', isolation: 'worktree',
        run_in_background: true, // isolate from gate1's message
        prompt: 'isolated work',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
    assert.equal(res.status, 0);
    // The warning was wrong on desktop (a named spawn is a subagent there
    // whether or not isolation is passed), so it is gone; the telemetry flag stays.
    assert.doesNotMatch(res.json?.systemMessage || '', /ordinary subagent|agent-teams\.md|AND passes isolation/i);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'ask');

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate2_fired, true);
  } finally {
    cleanup();
  }
});

test('gate2: does not fire with only one of name/isolation set, and can be toggled off', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const nameOnly = {
      session_id: 'sess-g2-name-only',
      agent_type: 'main',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'x', run_in_background: true, prompt: 'p' },
    };
    const isoOnly = {
      session_id: 'sess-g2-iso-only',
      agent_type: 'main',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', isolation: 'worktree', run_in_background: true, prompt: 'p' },
    };
    for (const payload of [nameOnly, isoOnly]) {
      const res = runHook('hooks/spawn-guard.mjs', payload, { env: baseEnv(dir) });
      assert.equal(res.status, 0);
      assert.doesNotMatch(res.json?.systemMessage || '', /ordinary subagent/i);
    }

    const toggledOff = {
      session_id: 'sess-g2-toggle-off',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', name: 'probe', isolation: 'worktree',
        run_in_background: true, prompt: 'p',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', toggledOff, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_ISOLATION_DEMOTION_NOTICE: 'false' },
    });
    assert.equal(res.status, 0);
    assert.doesNotMatch(res.json?.systemMessage || '', /ordinary subagent/i);

    const rows = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'));
    const row = rows.find((r) => r.session_id === 'sess-g2-toggle-off');
    assert.equal(row.gate2_fired, false, 'toggled off: gate2_fired must be false even though name+isolation are both set');
  } finally {
    cleanup();
  }
});

test('gate3 (shared-tree notice): fires only when BOTH name and isolation are absent', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-g3-fire',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose', model: 'sonnet', run_in_background: true, // isolate from gate1
        prompt: 'unnamed, unisolated work',
      },
    };
    // namegate off: this test isolates Gate 3 from Gate 4 (namegate), which
    // by default would autofill a name for this exact shape (main session,
    // explicitly background, no name) and legitimately suppress Gate 3 —
    // see spawn-namegate.test.mjs for that interaction.
    const res = runHook('hooks/spawn-guard.mjs', payload, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_NAMEGATE: 'false' },
    });
    assert.equal(res.status, 0);
    assert.match(res.json?.systemMessage || '', /own working tree/i);

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.gate3_fired, true);
  } finally {
    cleanup();
  }
});

test('gate3: naming the spawn suppresses it even without isolation, and it can be toggled off', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const named = {
      session_id: 'sess-g3-named',
      agent_type: 'main',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'x', run_in_background: true, prompt: 'p' },
    };
    const res1 = runHook('hooks/spawn-guard.mjs', named, { env: baseEnv(dir) });
    assert.equal(res1.status, 0);
    assert.doesNotMatch(res1.json?.systemMessage || '', /own working tree/i);

    const toggledOff = {
      session_id: 'sess-g3-toggle-off',
      agent_type: 'main',
      cwd: dir,
      tool_input: { subagent_type: 'general-purpose', model: 'sonnet', run_in_background: true, prompt: 'p' },
    };
    const res2 = runHook('hooks/spawn-guard.mjs', toggledOff, {
      env: { ...baseEnv(dir), CLAUDE_PLUGIN_OPTION_SHARED_TREE_NOTICE: 'false' },
    });
    assert.equal(res2.status, 0);
    assert.doesNotMatch(res2.json?.systemMessage || '', /own working tree/i);

    const rows = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'));
    assert.equal(rows.find((r) => r.session_id === 'sess-g3-named').gate3_fired, false);
    assert.equal(rows.find((r) => r.session_id === 'sess-g3-toggle-off').gate3_fired, false);
  } finally {
    cleanup();
  }
});

test('regression: fit-autofill + premium warrant + memory nudge + gates all coexist behind exactly one updatedInput', () => {
  const { dir, stateDir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'sess-regression-merge',
      agent_type: 'main',
      cwd: dir,
      tool_input: {
        subagent_type: 'general-purpose',
        // No model named: fit_autofill must set one from the routing table.
        // WARRANT: doubles as the WEIGHT declaration AND the premium warrant.
        prompt: 'WARRANT: weight 5 — architecture-level change, needs deep reasoning\ndo the big thing',
      },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, {
      env: {
        ...baseEnv(dir),
        CLAUDE_PLUGIN_OPTION_MEMORY_SEARCH: 'true',
        CLAUDE_PLUGIN_OPTION_MEMORY_BRIEF: 'true',
        CLAUDE_PLUGIN_OPTION_MEMORY_SEARCH_REPO: 'false',
      },
    });
    assert.equal(res.status, 0, `exited ${res.status}: ${res.stderr}`);
    assert.equal(decisionOf(res.json), 'proceed', JSON.stringify(res.json));

    // Exactly one updatedInput object, carrying every feature's contribution.
    const out = res.json.hookSpecificOutput;
    assert.equal(Object.keys(out).filter((k) => k === 'updatedInput').length, 1);
    assert.ok(out.updatedInput, 'updatedInput must be present (autofill sets the model)');
    assert.equal(out.updatedInput.model, 'opus', 'weight 5 must autofill to the routing table\'s opus');

    const rewrittenPrompt = String(out.updatedInput.prompt || '');
    assert.match(rewrittenPrompt, /STATUS:/i, 'the brevity reporting contract must still be injected');

    const row = readJsonl(join(stateDir, 'telemetry', 'spawns.jsonl'))[0];
    assert.equal(row.model_autofilled, true);
    assert.equal(row.declared_weight, 5);
    assert.equal(row.memory_addition_mode, 'nudge', 'memory nudge must still run alongside the gates');
    // The unnamed, unisolated spawn is backgrounded by the foreground fix (0.31.36), then named by
    // namegate, so gate3 no longer fires: every fix rides the same single updatedInput.
    assert.equal(out.updatedInput.run_in_background, true);
    assert.equal(row.gate1_action, 'fix');
    assert.equal(row.name_autofilled, true);
    assert.ok(out.updatedInput.name);
    assert.equal(row.gate3_fired, false);

    // Premium + weight-5 + WARRANT present -> no warrant denial.
    const denials = readJsonl(join(stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(denials.length, 0, `expected no denials: ${JSON.stringify(denials)}`);
  } finally {
    cleanup();
  }
});

test('worktree clause: isolation worktree gets one short command clause; no isolation, none; never twice', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const run = (sid, extra, prompt = 'TYPE: bounded-feature\nROLE: writer\nbuild the widget') => {
      const res = runHook('hooks/spawn-guard.mjs', {
        session_id: sid, agent_type: 'main', cwd: dir,
        tool_input: { subagent_type: 'general-purpose', model: 'sonnet', name: 'widget-w', run_in_background: true, prompt, ...extra },
      }, { env: baseEnv(dir) });
      assert.equal(res.status, 0, res.stderr);
      return res.json?.hookSpecificOutput?.updatedInput?.prompt ?? '';
    };
    const wt = run('sess-wt-1', { isolation: 'worktree' });
    const m = wt.match(/\[agent-companion: worktree\] ([^\n]*)/);
    assert.ok(m, 'the clause is appended');
    assert.ok(m[0].length <= 400, `short: ${m[0].length}`);
    assert.match(m[1], /never cd into it/);
    assert.match(m[1], /Give git its own call: no cd, ;, variables or \$\( \) beside it, and git -C only on your own tree/);
    assert.match(m[1], /No heredocs \(<<\).*Save the script with Write, then run it/);
    assert.match(m[1], /one plain command so the queue can wrap it/);
    assert.equal(wt.split('[agent-companion: worktree]').length, 2, 'once');
    assert.doesNotMatch(run('sess-wt-2', {}), /agent-companion: worktree/, 'no isolation, no clause');
    const again = run('sess-wt-3', { isolation: 'worktree' }, 'build it\n[agent-companion: worktree] already here');
    assert.equal(again.split('[agent-companion: worktree]').length, 2, 'a brief that carries it is not given a second');
  } finally {
    cleanup();
  }
});
