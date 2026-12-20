// python_stdin_guard rewrite (0.36.21): an EMPTY heredoc alone on `python3 -` is corrected to `python3 -c ''` instead of
// refused (Python 3.14 on Windows hangs on it; measured 2026-12-14: an empty heredoc spins, blank lines or one comment line do not).
// The pure rewrite (hooks/lib/python-stdin.mjs) runs in-process with an injected platform; the hook-level tests spawn
// hooks/poll-guard.mjs (stands down) and hooks/bash-tail.mjs (rewrites) and run on win32 only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import './helpers.mjs';
import { runHook, decisionOf, makeFixture, readJsonl } from './helpers.mjs';
import { pythonStdinCheck, pythonStdinRewrite, pythonStdinRewriteFor, pythonStdinGuard, PY_MSG } from '../hooks/lib/python-stdin.mjs';

const NL = '\n';
const P = 'python3';
const rw = (c, o = {}) => pythonStdinRewrite(c, { platform: 'win32', ...o });
const same = (c, o) => assert.equal(rw(c, o), null, JSON.stringify(c));

const REWRITTEN = [
  [`${P} - <<'E'${NL}E`, `${P} -c '' <<'E'${NL}E`],
  [`${P} - <<E${NL}E`, `${P} -c '' <<E${NL}E`],
  [`${P} - <<"E"${NL}E`, `${P} -c '' <<"E"${NL}E`],
  [`${P} - <<-'E'${NL}\tE`, `${P} -c '' <<-'E'${NL}\tE`],
  [`${P} - <<'E' 2>/dev/null || echo nopy${NL}E`, `${P} -c '' <<'E' 2>/dev/null || echo nopy${NL}E`],
  [`${P} - <<'E' 2>/dev/null || echo nopy${NL}E${NL}grep -n x f | head`, `${P} -c '' <<'E' 2>/dev/null || echo nopy${NL}E${NL}grep -n x f | head`],
  [`${P} - 2>/dev/null <<'E'${NL}E`, `${P} -c '' 2>/dev/null <<'E'${NL}E`],
  [`${P} - >out.txt <<'E'${NL}E`, `${P} -c '' >out.txt <<'E'${NL}E`],
  [`${P} -u - a b <<'E'${NL}E`, `${P} -u -c '' a b <<'E'${NL}E`],
  [`${P} - a b <<'E'${NL}E`, `${P} -c '' a b <<'E'${NL}E`],
  [`py -3 - <<'E'${NL}E`, `py -3 -c '' <<'E'${NL}E`],
  [`${P} - <<'E'${NL}E${NL}${P} - <<'F'${NL}F`, `${P} -c '' <<'E'${NL}E${NL}${P} -c '' <<'F'${NL}F`],
  [`FOO=1 timeout 5 ${P} - <<'E'${NL}E`, `FOO=1 timeout 5 ${P} -c '' <<'E'${NL}E`],
  [`if true; then ${P} - <<'E'${NL}E${NL}fi`, `if true; then ${P} -c '' <<'E'${NL}E${NL}fi`],
  [`${P} - <<'E'`, `${P} -c '' <<'E'`], // no closing line: still an empty program
];

test('rewrite: the plain empty heredoc on `-` becomes `-c \'\'`, the rest untouched', () => {
  for (const [from, to] of REWRITTEN) {
    if (to === null) continue;
    const r = rw(from);
    assert.ok(r, JSON.stringify(from));
    assert.equal(r.command, to);
    assert.equal(pythonStdinCheck(r.command, { platform: 'win32' }), null, 'the corrected text passes the guard');
  }
  assert.equal(rw(REWRITTEN[11][0]).count, 2);
});

test('rewrite: blank lines or one comment line are no hang and no rewrite (allowed as today)', () => {
  for (const c of [`${P} - <<'E'${NL}${NL}E`, `${P} - <<'E'${NL}${NL}   ${NL}E`, `${P} - <<'E'${NL}# note${NL}E`]) {
    assert.equal(pythonStdinCheck(c, { platform: 'win32' }), null, JSON.stringify(c));
    same(c);
  }
});

test('rewrite: everything less plain keeps the refusal (no rewrite)', () => {
  const keep = [
    `${P} - < /dev/null`,                                    // not a heredoc
    `${P} -`,
    `${P}`,
    `${P} <<'E'${NL}E`,                                      // bare python3: not a `-` word
    `${P} - <<'E' <<'F'${NL}E${NL}F`,                        // two heredocs on one command
    `${P} - <<'E' < /dev/null${NL}E`,                        // two stdin redirects
    `echo x | ${P} - <<'E'${NL}E`,                           // piped into (the pipe wins in bash anyway)
    `for i in 1 2; do ${P} - <<'E'${NL}E${NL}done`,          // a loop
    `(${P} - <<'E'${NL}E${NL})`,                             // a subshell
    `{ ${P} - <<'E'${NL}E${NL}}`,                            // a group
    `x=$(${P} - <<'E'${NL}E${NL})`,                          // a substitution
    `f() { ${P} - <<'E'${NL}E${NL}}${NL}f`,                  // a function
    `${P} -- <<'E'${NL}E`,                                   // `--`
    `${P} - <<'E'${NL}E${NL}${P} - < /dev/null`,             // one rewritable, one not: nothing is rewritten
    `${P} - <<'E'${NL}E # guard-ack: python-stdin`,          // acknowledged: allowed as is
  ];
  for (const c of keep) same(c);
  assert.equal(rw(`${P} - <<'E'${NL}print(1)${NL}E`), null, 'a body: nothing to do');
  assert.equal(rw(`echo hi`), null);
});

test('rewrite: only on win32, only in deny mode; warn and off keep their meaning', () => {
  const c = `${P} - <<'E'${NL}E`;
  assert.equal(pythonStdinRewrite(c, { platform: 'linux' }), null);
  assert.equal(rw(c, { mode: 'warn' }), null);
  assert.equal(rw(c, { mode: 'off' }), null);
  assert.ok(rw(c, { mode: 'DENY' }));
  assert.equal(pythonStdinCheck(c, { platform: 'win32', mode: 'warn' }).mode, 'warn');
  assert.equal(pythonStdinCheck(c, { platform: 'win32', mode: 'off' }), null);
  assert.equal(pythonStdinCheck(c, { platform: 'win32' }).mode, 'deny', 'the pure judge still says deny');
});

test('rewrite: the size cap and a settings rule leave the command alone', () => {
  const c = `${P} - <<'E'${NL}E`;
  assert.equal(rw(c, { cap: c.length + 3 }), null, 'the correction would pass the cap');
  assert.ok(rw(c, { cap: c.length + 4 }));
  assert.ok(rw(c, { cap: 3 }), 'a command already over the cap is not blocked from the correction');
  const p = { tool_input: { command: c } };
  assert.ok(pythonStdinRewriteFor(p, { platform: 'win32', hit: () => false }));
  assert.equal(pythonStdinRewriteFor(p, { platform: 'win32', hit: (q, t) => t.includes("-c ''") }), null);
  assert.equal(pythonStdinRewriteFor(p, { platform: 'win32', hit: () => true }), null);
});

test('guard: a rewritable command is not refused and writes no denial row; the others still do', () => {
  const fx = makeFixture();
  try {
    const pay = (c) => ({ session_id: 's', tool_name: 'Bash', tool_input: { command: c } });
    assert.equal(pythonStdinGuard(pay(`${P} - <<'E'${NL}E`), { platform: 'win32' }), null);
    assert.equal(pythonStdinGuard(pay(`${P} - <<'E'${NL}E`), { platform: 'win32', hit: () => true })?.mode, 'deny');
    assert.equal(pythonStdinGuard(pay(`${P} - < /dev/null`), { platform: 'win32' })?.mode, 'deny');
    assert.equal(pythonStdinGuard(pay(`${P} - <<'E'${NL}E`), { platform: 'win32', mode: 'warn' })?.mode, 'warn');
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((r) => r.guard === 'python-stdin');
    assert.deepEqual(rows.map((r) => r.outcome), ['deny', 'deny', 'warn']);
  } finally { fx.cleanup(); }
});

test('the refusal text starts with what to write instead', () => {
  assert.match(PY_MSG, /^Give Python a program: `python3 -c '\.\.\.'`, a script file, or a heredoc with a body\. /);
  assert.ok(PY_MSG.length > 200 && PY_MSG.includes('# guard-ack: python-stdin'));
});

// Hook level: the real platform decides, so win32 only.
const winOnly = { skip: process.platform !== 'win32' };
const pl = (command, tool_name = 'Bash') => ({ hook_event_name: 'PreToolUse', session_id: 'sess-py', tool_name, tool_input: { command }, permission_mode: 'bypassPermissions' });
const GATE = 'CLAUDE_PLUGIN_OPTION_RESOURCE_GATE';
const tailEnv = (fx, extra = {}) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), [GATE]: 'off', ...extra });
const E = `${P} - <<'E' 2>/dev/null || echo nopy${NL}E${NL}grep -n x f`;

test('hook: poll-guard stands down, bash-tail rewrites, and the row is its own outcome', winOnly, () => {
  const fx = makeFixture();
  try {
    const a = runHook('hooks/poll-guard.mjs', pl(E), { env: {} });
    assert.equal(decisionOf(a.json), null, 'no refusal');
    const b = runHook('hooks/bash-tail.mjs', pl(E), { env: tailEnv(fx) });
    assert.equal(b.json.hookSpecificOutput.updatedInput.command, `${P} -c '' <<'E' 2>/dev/null || echo nopy${NL}E${NL}grep -n x f`);
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((r) => r.guard === 'python-stdin');
    assert.deepEqual(rows.map((r) => r.outcome), ['rewrite']);
  } finally { fx.cleanup(); }
});

test('hook: other verdicts and the options are unchanged', winOnly, () => {
  const fx = makeFixture();
  try {
    assert.equal(decisionOf(runHook('hooks/poll-guard.mjs', pl(`${P} - < /dev/null`), { env: {} }).json), 'deny');
    assert.equal(decisionOf(runHook('hooks/poll-guard.mjs', pl(`for i in 1; do ${P} - <<'E'${NL}E${NL}done`), { env: {} }).json), 'deny');
    for (const [mode, want] of [['warn', 'proceed'], ['off', null]]) {
      const env = { CLAUDE_PLUGIN_OPTION_PYTHON_STDIN_GUARD: mode };
      assert.equal(decisionOf(runHook('hooks/poll-guard.mjs', pl(E), { env }).json), want, mode);
      assert.equal(runHook('hooks/bash-tail.mjs', pl(E), { env: tailEnv(fx, env) }).json, null, 'no rewrite in ' + mode);
    }
    assert.equal(decisionOf(runHook('hooks/poll-guard.mjs', pl(E + ' # guard-ack: python-stdin'), { env: {} }).json), null);
    assert.equal(runHook('hooks/bash-tail.mjs', pl(E + ' # guard-ack: python-stdin'), { env: tailEnv(fx) }).json, null);
    assert.equal(runHook('hooks/bash-tail.mjs', pl(E, 'PowerShell'), { env: tailEnv(fx) }).json, null);
    assert.equal(runHook('hooks/bash-tail.mjs', pl(`${P} - < /dev/null`), { env: tailEnv(fx) }).json, null);
  } finally { fx.cleanup(); }
});

test('hook: combined with the resource gate rewrite, both survive', winOnly, () => {
  const fx = makeFixture();
  try {
    const cmd = `${P} - <<'E'${NL}E${NL}npx vitest run`;
    const r = runHook('hooks/bash-tail.mjs', pl(cmd), { env: tailEnv(fx, { [GATE]: 'rewrite' }) });
    const out = r.json.hookSpecificOutput.updatedInput.command;
    assert.match(out, /resource-queue|run --class/);
    assert.ok(out.includes(`python3 -c '\\'''\\'' <<`) && !out.includes(`${P} - <<`), out);
  } finally { fx.cleanup(); }
});

test('hook: a correction survives the final size guard that drops later wraps', winOnly, () => {
  const fx = makeFixture();
  try {
    const cmd = `${P} - <<'E'${NL}E${NL}npm test -- x`;
    const r = runHook('hooks/bash-tail.mjs', pl(cmd), { env: tailEnv(fx, { CLAUDE_PLUGIN_OPTION_MAX_WRAPPED_COMMAND_CHARS: String(cmd.length + 10) }) });
    assert.equal(r.json.hookSpecificOutput.updatedInput.command, `${P} -c '' <<'E'${NL}E${NL}npm test -- x`);
  } finally { fx.cleanup(); }
});

// Dispatcher level (hooks/lib/dispatch-run.mjs + hooks/lib/python-stdin-net.mjs): the registry's PreToolUse handlers run together and
// the last check refuses a call whose final command still hangs. In-process dispatch() over the real hooks/handlers.json rows.
import { dispatch, loadRegistry } from '../hooks/lib/dispatch-run.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';
import { pythonStdinNet } from '../hooks/lib/python-stdin-net.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const REG = loadRegistry(join(HOOKS, 'handlers.json')) || [];
const EMPTY = `${P} - <<'E'${NL}E`;

async function viaDispatch(command, { env = {}, session = 'sess-py', drop = [], tool = 'Bash', extra = {}, input = {} } = {}) {
  const fx = makeFixture();
  const set = { AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), [GATE]: 'off', ...env };
  const saved = {};
  for (const k of Object.keys(set)) { saved[k] = process.env[k]; if (set[k] === undefined) delete process.env[k]; else process.env[k] = set[k]; }
  try {
    const base = pl(command, tool);
    const stdin = JSON.stringify({ ...base, tool_input: { ...base.tool_input, ...input }, session_id: session, cwd: fx.dir, ...extra });
    const rows = REG.filter((r) => !drop.includes(r.id));
    const out = await dispatch({ event: 'PreToolUse', stdin, rows, hooksDir: HOOKS, mode: 'processes' });
    let json = null;
    try { json = out.stdout ? JSON.parse(out.stdout) : null; } catch { /* not JSON */ }
    const hso = (json && json.hookSpecificOutput) || {};
    return { out, json, decision: hso.permissionDecision || null, reason: hso.permissionDecisionReason || '', command: hso.updatedInput ? hso.updatedInput.command : null, rows: denialRows(fx) };
  } finally {
    for (const k of Object.keys(set)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    fx.cleanup();
  }
}
function denialRows(fx) { try { return readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((r) => r.guard === 'python-stdin'); } catch { return []; } }


const FIXED = `${P} -c '' <<'E' 2>/dev/null || echo nopy${NL}E${NL}grep -n x f`;
const OPT = (n) => `CLAUDE_PLUGIN_OPTION_${n}`;

test('dispatcher: the normal call runs corrected, with no refusal and one rewrite row', winOnly, async () => {
  const r = await viaDispatch(E);
  assert.equal(r.decision, null);
  assert.equal(r.command, FIXED);
  assert.deepEqual(r.rows.map((x) => x.outcome), ['rewrite']);
});

test('dispatcher: a served call (bash-tail passes it through) is refused with the guard message', winOnly, async () => {
  const r = await viaDispatch(E, { session: 'served:abc' });
  assert.equal(r.decision, 'deny');
  assert.equal(r.reason, PY_MSG);
  assert.equal(r.command, null);
  assert.deepEqual(r.rows.map((x) => x.outcome), ['deny']);
});

test('dispatcher: bash-tail lost (its handler is not in the run) is refused', winOnly, async () => {
  assert.ok(REG.some((r) => r.id === 'pretooluse.bash-tail'), 'the registry has the bash-tail row');
  const r = await viaDispatch(E, { drop: ['pretooluse.bash-tail'] });
  assert.equal(r.decision, 'deny');
  assert.equal(r.reason, PY_MSG);
});

test('dispatcher: guard option warn and off make no rewrite and no refusal; an acknowledged command passes as written', winOnly, async () => {
  for (const mode of ['warn', 'off']) {
    const r = await viaDispatch(E, { env: { [OPT('PYTHON_STDIN_GUARD')]: mode } });
    assert.equal(r.decision, null, mode);
    assert.equal(/python/i.test(r.out.stdout), mode === 'warn', 'only warn adds the note: ' + mode);
    assert.equal(r.command, null, 'no rewrite in ' + mode);
    assert.ok(!r.rows.some((x) => x.outcome === 'rewrite' || x.outcome === 'deny'), mode);
  }
  const ack = await viaDispatch(E + ' # guard-ack: python-stdin');
  assert.equal(ack.decision, null);
  assert.equal(ack.command, null);
});

test('dispatcher: a size cap too small for the correction is refused, not run as written', winOnly, async () => {
  const r = await viaDispatch(E, { env: { [OPT('MAX_WRAPPED_COMMAND_CHARS')]: String(E.length + 3) } });
  assert.equal(r.decision, 'deny');
  assert.equal(r.reason, PY_MSG);
});

test('dispatcher: `nvm use` and the empty heredoc in one command: the correction is made, the nvm rewriter leaves a command with a heredoc alone', winOnly, async () => {
  const r = await viaDispatch(`nvm use 20.1.0${NL}${E}`, { env: { [OPT('NODE_SWITCH_COMMAND')]: 'echo switched-{version}' } });
  assert.equal(r.decision, null);
  assert.equal(r.command, `nvm use 20.1.0${NL}${FIXED}`, 'nodeSwitchRewrite declines any command with <<: nothing of it is lost');
});

test('dispatcher: a background call keeps run_in_background and the correction', winOnly, async () => {
  const r = await viaDispatch(E, { input: { run_in_background: true } });
  assert.equal(r.decision, null);
  assert.equal(r.command, FIXED);
  assert.equal(r.json.hookSpecificOutput.updatedInput.run_in_background, true);
});

test('dispatcher: the resource gate quotes the corrected text, the original is gone; the output cap leaves a heredoc command alone', winOnly, async () => {
  const cmd = `${P} - <<'E'${NL}E${NL}npx vitest run`;
  const g = await viaDispatch(cmd, { env: { [GATE]: 'rewrite', AC_RESOURCE_LEASE: undefined } }) // the suite runs inside a queue lease, which switches the gate off;
  assert.equal(g.decision, null);
  assert.match(g.command, /resource-queue|run --class/);
  assert.ok(g.command.includes(`python3 -c '\\'''\\'' <<`) && !g.command.includes(`${P} - <<`), g.command);
  const t = await viaDispatch(`${P} - <<'E'${NL}E${NL}npm test -- x`);
  assert.equal(t.decision, null);
  assert.equal(t.command, `${P} -c '' <<'E'${NL}E${NL}npm test -- x`, 'bash-tail cannot wrap a command with a heredoc (blockers): only the correction');
});

test('dispatcher: a call that is not the plain case is untouched by the net (a PowerShell call, a body, no python)', winOnly, async () => {
  for (const [c, tool] of [[E, 'PowerShell'], [`${P} - <<'E'${NL}print(1)${NL}E`, 'Bash'], [`cat <<'E'${NL}E`, 'Bash']]) {
    const r = await viaDispatch(c, { tool });
    assert.equal(r.decision, null, c);
    assert.ok(!r.rows.some((x) => x.outcome === 'deny'), c);
  }
});

// The net alone: the last check on the merged reply of a call poll-guard stood down for.
test('net: refuses when the final command still holds the original text, bare or quote-escaped inside a wrapper', winOnly, () => {
  const fx = makeFixture();
  try {
    const payload = { session_id: 's', cwd: fx.dir, tool_name: 'Bash', tool_input: { command: EMPTY } };
    const reply = (command) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command } } });
    const esc = (t) => t.replace(/'/g, `'\\''`);
    assert.ok(pythonStdinNet(payload, ''), 'no reply at all: the original runs');
    assert.ok(pythonStdinNet(payload, reply(EMPTY)), 'unchanged');
    assert.ok(pythonStdinNet(payload, reply(`bash -c '${esc(EMPTY)}'`)), 'the original inside quotes');
    assert.ok(pythonStdinNet(payload, reply(`echo 1${NL}${EMPTY}`)), 'the original after other text');
    assert.equal(pythonStdinNet(payload, reply(`bash -c '${esc(`${P} -c '' <<'E'${NL}E`)}'`)), null, 'the corrected text inside quotes passes');
    assert.equal(pythonStdinNet(payload, reply(`${P} -c '' <<'E'${NL}E`)), null);
    assert.equal(pythonStdinNet(payload, JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } })), null, 'already refused');
    assert.equal(pythonStdinNet({ ...payload, tool_input: { command: `${P} - < /dev/null` } }, ''), null, 'not a command poll-guard stood down for');
  } finally { fx.cleanup(); }
});

// 0.36.22: the cheap gate before the module loads looks for a python launcher as a word, not the letters "py" (copy, happy).
import { netCandidate, PY_WORD as NET_PY_WORD } from '../hooks/lib/python-stdin-net.mjs';
import { PY_WORD } from '../hooks/lib/dispatch-run.mjs';
test('cheap gate: a heredoc that only contains the letters py is not a candidate; a real launcher still is', () => {
  const cmd = (c) => ({ tool_name: 'Bash', tool_input: { command: c } });
  for (const c of ["cp a b <<'E'\nhappy copy of x.py\nE", "cat <<'E'\ncopy happy pyramid\nE"]) {
    assert.equal(netCandidate(cmd(c)), false, c);
    assert.equal(PY_WORD.test(c), false, c);
  }
  for (const c of ["python3 - <<'E'\nE", "py -3 - <<'E'\nE", "/c/Python314/python.exe - <<'E'\nE", "C:\\Python314\\python.exe - <<'E'\nE", "cd x && python - <<'E'\nE", "uv run python3 - <<'E'\nE"]) {
    assert.equal(netCandidate(cmd(c)), true, c);
    assert.equal(PY_WORD.test(c), true, c);
  }
});
test('cheap gate: the dispatcher and the net module use the same word test', () => {
  assert.equal(PY_WORD.source, NET_PY_WORD.source);
  assert.equal(PY_WORD.flags, NET_PY_WORD.flags);
});
