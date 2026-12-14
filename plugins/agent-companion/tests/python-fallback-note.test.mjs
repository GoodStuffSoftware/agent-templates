// The note after an empty-python rewrite (hooks/lib/python-fallback.mjs): when the part after `||` of a rewritten call does more
// than echo / printf / true / `:`, the agent is told it did not run. Everything else gets no note, and the rewrite is unchanged.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runHook, makeFixture } from './helpers.mjs';
import { pythonStdinRewrite } from '../hooks/lib/python-stdin.mjs';
import { pythonFallbackWork, PY_FALLBACK_NOTE } from '../hooks/lib/python-fallback.mjs';

const NL = '\n';
const P = 'python3';
const H = `${P} - <<'E'`;
const note = (call, tail = '') => {
  const cmd = `${call}${NL}E${tail ? NL + tail : ''}`;
  const r = pythonStdinRewrite(cmd, { platform: 'win32' });
  assert.ok(r, 'the call is rewritten: ' + JSON.stringify(cmd));
  return pythonFallbackWork(cmd, r.command);
};

const WORK = [
  `${H} || node a && echo b`,
  `${H} || { echo x && node run.js; }`,
  `${H} || (echo x && node run.js)`,
  `${H} || node -e "console.log(1)"`,
  `${H} || (echo x; node run.js)`,
  `${H} || { echo x; node run.js; }`,
  `${H} || echo x | tee out.txt`,
  `${H} || echo x > out.txt`,
  `${H} || echo x >> out.txt`,
  `${H} || printf 'a' 2> err.log`,
  `${H} 2>/dev/null || node -e 'a || b'`,
  `${H} || echo $(node -v)`,
  `${H} || exit 1`,
  `${H} || FOO=1 node run.js`,
  `${H} || echo "a" || node run.js`,
  `${H} || echo x${NL}`.replace(/\n$/, '') + ' || git status',
];
const QUIET = [
  `${H} || echo x && node run.js`,
  `${H} || true && make`,
  `${H}`,
  `${H} || echo nopy`,
  `${H} || true`,
  `${H} || :`,
  `${H} || printf 'no python\\n'`,
  `${H} 2>/dev/null || echo nopy`,
  `${H} || echo x >&2`,
  `${H} || echo x > /dev/null 2>&1`,
  `${H} || { echo x; }`,
  `${H} || (echo x; true)`,
  `${H} || echo x && echo y`,
  `${H} || echo x; node run.js`,
  `${H} || echo x & node run.js`,
  `${H} && node run.js`,
  `${H}; node run.js || true`,
];

test('fallback note: real work after || of a rewritten call gives the note', () => {
  for (const c of WORK) assert.equal(note(c), true, c);
});

test('fallback note: nothing, echo, printf, true, `:` and other shapes give no note', () => {
  for (const c of QUIET) assert.equal(note(c), false, c);
});

test('fallback note: || in quotes, in an earlier command, in a later line or in another heredoc gives no note', () => {
  assert.equal(note(`echo "a || node x"; ${H}`), false);
  assert.equal(note(`${H}`, `node -e "a || b" || node z`), false);
  assert.equal(note(`${H}`, `cat <<'F'${NL}x || node y${NL}F`), false);
  assert.equal(note(`${P} -c 'print(1)' || node a${NL}${H}`), false);
});

test('fallback note: several python calls in one command give the note when any one has real work', () => {
  const c = `${H} || echo x${NL}E${NL}${P} - <<'F' || node run.js${NL}F`;
  const r = pythonStdinRewrite(c, { platform: 'win32' });
  assert.equal(r.count, 2);
  assert.equal(pythonFallbackWork(c, r.command), true);
  const q = `${H} || true${NL}E${NL}${P} - <<'F' || echo y${NL}F`;
  assert.equal(pythonFallbackWork(q, pythonStdinRewrite(q, { platform: 'win32' }).command), false);
});

test('fallback note: a text that does not fit the rewrite gives no note', () => {
  assert.equal(pythonFallbackWork(`${H} || node a${NL}E`, 'something else'), false);
  assert.equal(pythonFallbackWork(null, null), false);
});

// Hook level: the note rides the hook's additionalContext, the rewrite is the same as before.
const winOnly = { skip: process.platform !== 'win32' };
const pl = (command) => ({ hook_event_name: 'PreToolUse', session_id: 'sess-pyfb', tool_name: 'Bash', tool_input: { command }, permission_mode: 'bypassPermissions' });
const tailEnv = (fx) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off' });

test('hook: real work after || adds the one line; echo only adds none; the rewrite is identical', winOnly, () => {
  const fx = makeFixture();
  try {
    const w = `${H} || node -e "1"${NL}E`;
    const a = runHook('hooks/bash-tail.mjs', pl(w), { env: tailEnv(fx) });
    assert.equal(a.json.hookSpecificOutput.updatedInput.command, `${P} -c '' <<'E' || node -e "1"${NL}E`);
    assert.equal(a.json.hookSpecificOutput.additionalContext, PY_FALLBACK_NOTE);
    const e = `${H} || echo nopy${NL}E`;
    const b = runHook('hooks/bash-tail.mjs', pl(e), { env: tailEnv(fx) });
    assert.equal(b.json.hookSpecificOutput.updatedInput.command, `${P} -c '' <<'E' || echo nopy${NL}E`);
    assert.equal(b.json.hookSpecificOutput.additionalContext, undefined);
  } finally { fx.cleanup(); }
});
