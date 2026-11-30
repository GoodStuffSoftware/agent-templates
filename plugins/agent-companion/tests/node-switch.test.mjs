// `nvm use <version>` rewrite: the pure function (hooks/lib/node-switch.mjs) and the hook
// (hooks/bash-tail.mjs, option node_switch_command). Hook payload fixtures only; nothing runs nvm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { nodeSwitchRewrite } from '../hooks/lib/node-switch.mjs';

const TPL = 'powershell -NoProfile -ExecutionPolicy Bypass -File "C:/tools/node-switch.ps1" {version}';
const NL = String.fromCharCode(10);
const sw = (v) => TPL.replace('{version}', v);

test('nodeSwitchRewrite: nvm use <version> becomes the template, all version forms', () => {
  for (const v of ['26.13.1', 'v26.13.1', '24', 'lts', 'LTS', '24.1']) {
    assert.equal(nodeSwitchRewrite(`nvm use ${v}`, TPL).command, sw(v), v);
  }
  assert.equal(nodeSwitchRewrite('nvm.exe use 24', TPL).command, sw('24'));
  assert.equal(nodeSwitchRewrite('NVM  use   24  ', TPL).command, sw('24') + '  ');
});

test('nodeSwitchRewrite: a segment of a ; && || or line-break chain is replaced and the others stay', () => {
  assert.equal(nodeSwitchRewrite('cd app && nvm use 24 && node -v', TPL).command, `cd app && ${sw('24')} && node -v`);
  assert.equal(nodeSwitchRewrite('nvm use 24; node -v', TPL).command, `${sw('24')}; node -v`);
  assert.equal(nodeSwitchRewrite('echo a || nvm use v22.22.2', TPL).command, `echo a || ${sw('v22.22.2')}`);
  assert.equal(nodeSwitchRewrite('echo a\nnvm use lts\necho b', TPL).command, `echo a\n${sw('lts')}\necho b`);
  const two = nodeSwitchRewrite('nvm use 22; nvm use 24', TPL);
  assert.equal(two.count, 2);
  assert.equal(two.command, `${sw('22')}; ${sw('24')}`);
});

test('nodeSwitchRewrite: everything else passes through (null)', () => {
  for (const c of [
    'nvm use', 'nvm list', 'nvm ls', 'nvm install 24', 'nvm install lts', 'nvm uninstall 22', 'nvm on', 'nvm current',
    'nvm use latest', 'nvm use 24 64', 'nvm use 24 | cat', 'nvm use 24 &', 'echo "nvm use 24"', "echo 'nvm use 24'",
    'echo nvm use 24', 'git commit -m "nvm use 24"', 'bash -c "nvm use 24"', 'echo $(nvm use 24)', 'nvmx use 24',
    ['cat <<EOF', 'nvm use 24', 'EOF'].join(NL), ["@'", 'nvm use 24', "'@"].join(NL), 'node -v', '',
  ]) assert.equal(nodeSwitchRewrite(c, TPL), null, JSON.stringify(c));
});

test('nodeSwitchRewrite: off without a usable template', () => {
  assert.equal(nodeSwitchRewrite('nvm use 24', ''), null);
  assert.equal(nodeSwitchRewrite('nvm use 24', '   '), null);
  assert.equal(nodeSwitchRewrite('nvm use 24', 'switch-node'), null, 'no {version} placeholder: misconfigured, off');
  assert.equal(nodeSwitchRewrite('nvm use 24', undefined), null);
});

// ---- the hook ----------------------------------------------------------------------------
const payload = (command, tool = 'Bash', extra = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-nvm', tool_name: tool,
  tool_input: { command, description: 'switch' }, permission_mode: 'bypassPermissions', ...extra,
});
const env = (fx, extra = {}) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), CLAUDE_PLUGIN_OPTION_NODE_SWITCH_COMMAND: TPL, ...extra });

test('hook: nvm use is rewritten silently by updatedInput in the Bash and the PowerShell tool', () => {
  const fx = makeFixture();
  try {
    for (const tool of ['Bash', 'PowerShell']) {
      const r = runHook('hooks/bash-tail.mjs', payload('nvm use 26.13.1', tool), { env: env(fx) });
      assert.equal(r.status, 0, tool);
      assert.equal(decisionOf(r.json), 'proceed', 'no permissionDecision');
      const out = r.json.hookSpecificOutput;
      assert.equal(out.updatedInput.command, sw('26.13.1'), tool);
      assert.equal(out.updatedInput.description, 'switch', 'other fields pass through');
      assert.equal(out.additionalContext, undefined, 'silent: no note');
    }
    const chain = runHook('hooks/bash-tail.mjs', payload('cd app && nvm use 24 && node -v'), { env: env(fx) });
    assert.equal(chain.json.hookSpecificOutput.updatedInput.command, `cd app && ${sw('24')} && node -v`);
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl')).filter((x) => x.event === 'node-switch-rewritten');
    assert.equal(rows.length, 3);
    assert.equal(rows[0].count, 1);
  } finally { fx.cleanup(); }
});

test('hook: off by default, and other nvm commands print nothing', () => {
  const fx = makeFixture();
  try {
    const off = runHook('hooks/bash-tail.mjs', payload('nvm use 24'), { env: { AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out') } });
    assert.equal(off.status, 0);
    assert.equal(off.stdout.trim(), '', 'option empty: nothing happens');
    for (const c of ['nvm use', 'nvm list', 'nvm install 24', 'nvm use latest']) {
      for (const tool of ['Bash', 'PowerShell']) {
        const r = runHook('hooks/bash-tail.mjs', payload(c, tool), { env: env(fx) });
        assert.equal(r.stdout.trim(), '', `${tool}: ${c}`);
      }
    }
  } finally { fx.cleanup(); }
});

// Review fix (finding 8): quotes are read by the shell's own rules. PowerShell has no backslash escape; its escape is the backtick.
const PS = 'powershell';
const BT = String.fromCharCode(96);

test('nodeSwitchRewrite, PowerShell: a path ending in a backslash does not swallow the rest, so the nvm segment is rewritten', () => {
  const cmd = 'Set-Location "C:\\proj\\"; nvm use 24';
  assert.equal(nodeSwitchRewrite(cmd, TPL, PS).command, `Set-Location "C:\\proj\\"; ${sw('24')}`);
  assert.equal(nodeSwitchRewrite(cmd, TPL, PS).count, 1);
  assert.equal(nodeSwitchRewrite(cmd, TPL, 'bash'), null, 'bash reads the backslash as an escape: the quote stays open (unchanged bash rule)');
  assert.equal(nodeSwitchRewrite(`Set-Location 'C:\\proj\\'; nvm use lts`, TPL, PS).command, `Set-Location 'C:\\proj\\'; ${sw('lts')}`);
});

test('nodeSwitchRewrite, PowerShell: a backtick-escaped quote stays inside the string, so text in it is not rewritten', () => {
  const inString = `echo "a${BT}"; nvm use 24;"`;
  assert.equal(nodeSwitchRewrite(inString, TPL, PS), null, 'one string, nothing to rewrite');
  assert.equal(nodeSwitchRewrite(inString, TPL, 'bash').count, 1, 'bash has no backtick escape: the quote closes there (unchanged bash rule)');
  // the backtick also protects a separator outside quotes, and the rewrite still reaches a real segment after a quoted one
  assert.equal(nodeSwitchRewrite(`echo a${BT}; nvm use 24`, TPL, PS), null, 'an escaped ; separates nothing');
  assert.equal(nodeSwitchRewrite(`echo "x${BT}"y"; nvm use 24`, TPL, PS).command, `echo "x${BT}"y"; ${sw('24')}`);
  // a bash-style \" inside a PowerShell string closes it (the string ends at that quote)
  assert.equal(nodeSwitchRewrite('echo "a\\"; nvm use 24', TPL, PS).command, `echo "a\\"; ${sw('24')}`);
});

test('hook: the PowerShell tool reads quotes the PowerShell way, Bash the bash way', () => {
  const fx = makeFixture();
  try {
    const cmd = 'Set-Location "C:\\proj\\"; nvm use 24';
    const ps = runHook('hooks/bash-tail.mjs', payload(cmd, 'PowerShell'), { env: env(fx) });
    assert.equal(ps.json.hookSpecificOutput.updatedInput.command, `Set-Location "C:\\proj\\"; ${sw('24')}`);
    const str = runHook('hooks/bash-tail.mjs', payload(`echo "a${BT}"; nvm use 24;"`, 'PowerShell'), { env: env(fx) });
    assert.equal(str.json, null, 'inside one PowerShell string');
    const bash = runHook('hooks/bash-tail.mjs', payload(cmd, 'Bash'), { env: env(fx) });
    assert.equal(bash.json, null, 'bash: the quote stays open');
  } finally { fx.cleanup(); }
});

test('hook: runs inside a subagent too', () => {
  const fx = makeFixture();
  try {
    const sub = runHook('hooks/bash-tail.mjs', payload('nvm use lts', 'Bash', { agent_id: 'agent-1', agent_type: 'agent-companion:ac-sonnet-low' }), { env: env(fx) });
    assert.equal(sub.json.hookSpecificOutput.updatedInput.command, sw('lts'));
  } finally { fx.cleanup(); }
});
