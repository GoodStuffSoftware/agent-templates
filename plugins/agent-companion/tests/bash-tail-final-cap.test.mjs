// The default cap (26000) and the final-command guard of hooks/bash-tail.mjs. Measured 2026-12-10 on Windows, Claude Code
// 2.1.336 and 2.1.341: a command bash received at 27,793 characters ran, one of about 28,793 was refused before it ran.
// Decision record: docs/adr/0004-bash-output-tail.md (Size cap).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import { WRAP_MAX_CHARS_DEFAULT } from '../hooks/lib/bash-tail.mjs';

const CAP = 'CLAUDE_PLUGIN_OPTION_MAX_WRAPPED_COMMAND_CHARS';
const GATE = 'CLAUDE_PLUGIN_OPTION_RESOURCE_GATE';
const payload = (command) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-finalcap', tool_name: 'Bash',
  tool_input: { command }, permission_mode: 'bypassPermissions',
});
const env = (fx, extra = {}) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), [GATE]: 'off', ...extra });
const pad = (n) => 'x'.repeat(n);
const tailCmd = (n) => `npm test -- ${pad(n)}`;

const wrappedLen = (fx, n) => {
  const r = runHook('hooks/bash-tail.mjs', payload(tailCmd(n)), { env: env(fx, { [CAP]: '0' }) });
  return r.json.hookSpecificOutput.updatedInput.command.length;
};

test('final cap: the default is 26000, below the 28.6K that Windows runs', () => {
  assert.equal(WRAP_MAX_CHARS_DEFAULT, 26000);
});

test('final cap: a wrap just under 26000 is made, one just over passes through unwrapped', () => {
  const fx = makeFixture();
  try {
    // The wrapper embeds the command twice, so the wrapped length grows by about 2 per character: find the last n that fits.
    let n = Math.floor((26000 - wrappedLen(fx, 5000)) / 2) + 5000;
    while (wrappedLen(fx, n) > 26000) n--;
    while (wrappedLen(fx, n + 1) <= 26000) n++;
    const under = runHook('hooks/bash-tail.mjs', payload(tailCmd(n)), { env: env(fx) });
    const len = under.json.hookSpecificOutput.updatedInput.command.length;
    assert.ok(len <= 26000 && len > 25990, `wrapped ${len}`);
    const over = runHook('hooks/bash-tail.mjs', payload(tailCmd(n + 1)), { env: env(fx) });
    assert.equal(over.json?.hookSpecificOutput?.updatedInput, undefined);
  } finally { fx.cleanup(); }
});

test('final cap: the gate rewrite stacked with the tail wrap never sends a command past the cap', () => {
  const fx = makeFixture();
  try {
    for (const n of [200, 3000, 9000, 11500, 12500, 14000]) {
      const cmd = `npm ci ${pad(n)}`; // npm ci is an install: the gate queues it, then the tail wraps the queued command
      const r = runHook('hooks/bash-tail.mjs', payload(cmd), { env: env(fx, { [GATE]: 'rewrite' }) });
      const sent = r.json?.hookSpecificOutput?.updatedInput?.command ?? cmd;
      assert.ok(sent.length <= 26000, `n=${n} sent ${sent.length}`);
      if (n === 200) { assert.match(sent, /resource-queue\.mjs/); assert.match(sent, /ac-bash-tail/); }
    }
  } finally { fx.cleanup(); }
});

test('final cap: an earlier rewriter that grows the command past the cap is dropped, the caller command runs as written', () => {
  const fx = makeFixture();
  try {
    const tpl = `echo ${pad(27000)} {version}`;
    const r = runHook('hooks/bash-tail.mjs', payload('nvm use 20.1.0'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_NODE_SWITCH_COMMAND: tpl }) });
    assert.equal(r.status, 0);
    assert.equal(r.json?.hookSpecificOutput?.updatedInput, undefined);
    // control: with the cap off the same rewrite is made
    const r0 = runHook('hooks/bash-tail.mjs', payload('nvm use 20.1.0'), { env: env(fx, { [CAP]: '0', CLAUDE_PLUGIN_OPTION_NODE_SWITCH_COMMAND: tpl }) });
    assert.ok(r0.json.hookSpecificOutput.updatedInput.command.length > 27000);
  } finally { fx.cleanup(); }
});

test('final cap: a caller command already over the cap still gets the rewrite, as on 0.36.10', () => {
  const fx = makeFixture();
  try {
    const caller = `nvm use 20.1.0; echo ${pad(27000)}`;
    assert.ok(caller.length > 26000);
    const r = runHook('hooks/bash-tail.mjs', payload(caller), { env: env(fx, { CLAUDE_PLUGIN_OPTION_NODE_SWITCH_COMMAND: 'echo switched-{version}' }) });
    assert.equal(r.status, 0);
    const sent = r.json?.hookSpecificOutput?.updatedInput?.command;
    assert.ok(sent && sent.startsWith('echo switched-20.1.0;'), 'the node switch rewrite is applied to an over-cap caller command');
  } finally { fx.cleanup(); }
});
