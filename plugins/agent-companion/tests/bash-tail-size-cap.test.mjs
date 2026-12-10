// Option max_wrapped_command_chars: above the cap the output tail is skipped and the resource gate
// denies instead of rewriting. Decision record: docs/adr/0004-bash-output-tail.md (Size cap).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';

const CAP = 'CLAUDE_PLUGIN_OPTION_MAX_WRAPPED_COMMAND_CHARS';
const GATE = 'CLAUDE_PLUGIN_OPTION_RESOURCE_GATE';
const payload = (command) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-sizecap', tool_name: 'Bash',
  tool_input: { command }, permission_mode: 'bypassPermissions',
});
const env = (fx, extra = {}) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), [GATE]: 'off', ...extra });
const rows = (fx, stream) => readJsonl(join(fx.stateDir, 'telemetry', stream));
const pad = (n) => 'x'.repeat(n);

test('size cap: a 20K long-runner is not tail-wrapped at the default cap, and a skipped size-cap row is written', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload(`npm test -- ${pad(20000)}`), { env: env(fx) });
    assert.equal(r.status, 0);
    assert.equal(r.json?.hookSpecificOutput?.updatedInput, undefined);
    const skipped = rows(fx, 'bash-tail.jsonl').filter((x) => x.event === 'skipped' && x.reason === 'size-cap');
    assert.equal(skipped.length, 1);
    assert.ok(skipped[0].wrapped_chars > 26000);
    assert.equal(rows(fx, 'bash-tail.jsonl').some((x) => x.event === 'wrapped'), false);
  } finally { fx.cleanup(); }
});

test('size cap: cap 0 means no cap, so the same command is wrapped', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload(`npm test -- ${pad(20000)}`), { env: env(fx, { [CAP]: '0' }) });
    assert.ok(r.json.hookSpecificOutput.updatedInput.command.length > 40000);
    assert.equal(rows(fx, 'bash-tail.jsonl').some((x) => x.event === 'wrapped'), true);
  } finally { fx.cleanup(); }
});

test('size cap: a 31K gated command in rewrite mode is denied with the queue command and a size-capped row', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload(`npm ci ${pad(31000)}`), { env: env(fx, { [GATE]: 'rewrite' }) });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /resource-queue\.mjs' run --class install/);
    assert.equal(out.updatedInput, undefined);
    assert.match(out.permissionDecisionReason, /above the 26000-character limit/);
    assert.doesNotMatch(out.permissionDecisionReason, /permission mode/);
    const g = rows(fx, 'resource-gate.jsonl');
    assert.equal(g.some((x) => x.event === 'size-capped' && x.step === 'gate' && x.wrapped_chars > 26000), true);
    assert.equal(g.some((x) => x.event === 'denied'), true);
  } finally { fx.cleanup(); }
});

test('size cap: the same gated command is rewritten when the cap is 0', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload(`npm ci ${pad(31000)}`), { env: env(fx, { [GATE]: 'rewrite', [CAP]: '0', CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' }) });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.match(out.updatedInput.command, /resource-queue\.mjs' run --class install/);
  } finally { fx.cleanup(); }
});

test('size cap: a 1K command behaves as before (wrapped, no size-cap row)', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload(`npm test -- ${pad(1000)}`), { env: env(fx) });
    assert.ok(r.json.hookSpecificOutput.updatedInput.command.length > 1000);
    const b = rows(fx, 'bash-tail.jsonl');
    assert.equal(b.some((x) => x.event === 'wrapped'), true);
    assert.equal(b.some((x) => x.reason === 'size-cap'), false);
  } finally { fx.cleanup(); }
});
