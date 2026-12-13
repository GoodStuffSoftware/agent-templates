// Advisory hook window-check (publish-check and chip-check were removed; see removed-hooks.test.mjs). Synthetic fixtures only;
// every state file lands in a temp home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import {
  WINDOW_NOTE, claim, stateFilePath, CLAIM_KEEP_MS, addsUnhiddenSpawn,
} from '../hooks/lib/advisory-a.mjs';
import { hooksConfig } from './lib/registrations.mjs';

const note = (r) => r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext;
const quiet = (r) => { assert.equal(r.status, 0); assert.equal(r.stdout.trim(), ''); };
const OFF = (k) => ({ env: { [`CLAUDE_PLUGIN_OPTION_${k}`]: 'false' } });

test('hooks.json registers window-check with its matcher and option', () => {
  const j = hooksConfig();
  const find = (f) => j.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.args.some((a) => a.endsWith(f))));
  assert.equal(find('window-check.mjs').matcher, '^(Write|Edit)$');
  const pj = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8'));
  const opts = pj.userConfig || pj.options || {};
  assert.equal(opts.window_check.default, true);
});

test('note length stays short', () => {
  assert.ok(WINDOW_NOTE.length < 300);
});

test('addsUnhiddenSpawn: flags and passes', () => {
  const mod = 'node:child_process'; // not a literal import line: the windowsHide scan would read one as a real import
  const cp = `import { spawn } from '${mod}';\n`;
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', ['status']);`), true);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', ['status'], { stdio: 'ignore' });`), true);
  assert.equal(addsUnhiddenSpawn(`${cp}execSync('ls');`), true);
  assert.equal(addsUnhiddenSpawn("const cp = require('child_process');\ncp.fork('x.js');"), true);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', ['status'], { windowsHide: true });`), false);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', [], {\n  detached: true,\n  windowsHide: true,\n});`), false);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', [], opts);`), false); // cannot tell
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', [], { ...base });`), true);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('git', [], ...rest);`), false);
  // not child_process
  assert.equal(addsUnhiddenSpawn('const m = /a/.exec(s);\nre.exec(x);'), false);
  assert.equal(addsUnhiddenSpawn("spawn('x');"), false); // no child_process in file
  assert.equal(addsUnhiddenSpawn(`${cp}// spawn('x')\n * exec(y)`), false);
  assert.equal(addsUnhiddenSpawn(`${cp}function spawn(a) {}\nasync function exec(a) {}`), false);
  assert.equal(addsUnhiddenSpawn(`${cp}db.exec('select 1'); obj.spawn(2);`), false);
  assert.equal(addsUnhiddenSpawn(`${cp}spawn('x', [`), false); // unclosed (partial edit)
  assert.equal(addsUnhiddenSpawn('', 'child_process'), false);
});

test('window-check: Write fires once per file; subagent also; option off silent', () => {
  const fx = makeFixture();
  try {
    const mod = 'node:child_process';
    const content = `import { spawn } from '${mod}';\nspawn('node', ['a.js']);\n`;
    const p = { session_id: 's1', tool_name: 'Write', tool_input: { file_path: 'C:/fake/a.mjs', content } };
    const r = runHook('hooks/window-check.mjs', p);
    assert.equal(note(r), WINDOW_NOTE);
    assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined);
    quiet(runHook('hooks/window-check.mjs', p));
    assert.equal(note(runHook('hooks/window-check.mjs', { ...p, agent_id: 'w1', session_id: 's2' })), WINDOW_NOTE);
    assert.equal(note(runHook('hooks/window-check.mjs', { ...p, tool_input: { ...p.tool_input, file_path: 'C:/fake/b.ts' } })), WINDOW_NOTE);
    quiet(runHook('hooks/window-check.mjs', { ...p, session_id: 's3', tool_input: { ...p.tool_input, file_path: 'C:/fake/c.py' } }));
    quiet(runHook('hooks/window-check.mjs', { ...p, session_id: 's4', tool_input: { file_path: 'C:/fake/d.js', content: content.replace("['a.js']", "['a.js'], { windowsHide: true }") } }));
    quiet(runHook('hooks/window-check.mjs', { ...p, session_id: 's5' }, OFF('WINDOW_CHECK')));
  } finally { fx.cleanup(); }
});

test('window-check: Edit judges new_string, reads the file for child_process', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'x.js');
    writeFileSync(f, "const { spawn } = require('child_process');\n");
    const edit = (ns, sid) => runHook('hooks/window-check.mjs',
      { session_id: sid, tool_name: 'Edit', tool_input: { file_path: f, old_string: 'a', new_string: ns } });
    assert.equal(note(edit("spawn('a', []);", 'e1')), WINDOW_NOTE);
    quiet(edit("spawn('a', [], { windowsHide: true });", 'e2'));
    quiet(edit('const y = 2;', 'e3'));
    quiet(runHook('hooks/window-check.mjs', { session_id: 'e4', tool_name: 'Edit', tool_input: { file_path: join(fx.dir, 'missing.js'), new_string: "spawn('a');" } }));
    quiet(runHook('hooks/window-check.mjs', { session_id: 'e5', tool_name: 'Edit', tool_input: { file_path: f } }));
  } finally { fx.cleanup(); }
});

test('window-check: status-checks.jsonl rows on the firing path only (shown, then resolved once)', () => {
  const fx = makeFixture();
  try {
    const mod = 'node:child_process';
    const bad = `import { spawn } from '${mod}';\nspawn('node', ['a.js']);\n`;
    const good = `import { spawn } from '${mod}';\nspawn('node', ['a.js'], { windowsHide: true });\n`;
    const rows = () => { const f = join(fx.stateDir, 'telemetry', 'status-checks.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
    const w = (sid, file, content) => runHook('hooks/window-check.mjs', { session_id: sid, tool_name: 'Write', tool_input: { file_path: file, content } });
    quiet(w('sc1', 'C:/fake/ok.mjs', good));
    assert.equal(rows().length, 0, 'a passing check with nothing flagged writes no row');
    assert.equal(note(w('sc1', 'C:/fake/a.mjs', bad)), WINDOW_NOTE);
    quiet(w('sc1', 'C:/fake/a.mjs', bad));
    let r = rows();
    assert.equal(r.length, 1, 'a repeat flag (no note shown) writes no row');
    assert.deepEqual([r[0].check, r[0].shown, r[0].resolved, r[0].session_id], ['window', true, false, 'sc1']);
    assert.match(r[0].path_hash, /^[0-9a-f]{16}$/);
    assert.ok(r[0].at);
    quiet(w('sc2', 'C:/fake/a.mjs', good));
    assert.equal(rows().length, 1, 'a pass in another session does not resolve');
    quiet(w('sc1', 'C:/fake/a.mjs', good));
    r = rows();
    assert.equal(r.length, 2);
    assert.deepEqual([r[1].shown, r[1].resolved, r[1].path_hash], [false, true, r[0].path_hash]);
    quiet(w('sc1', 'C:/fake/a.mjs', good));
    assert.equal(rows().length, 2, 'resolved once');
    quiet(runHook('hooks/window-check.mjs', { session_id: 'sc3', tool_name: 'Write', tool_input: { file_path: 'C:/fake/b.mjs', content: bad } }, OFF('WINDOW_CHECK')));
    assert.equal(rows().length, 2, 'option off: no row');
  } finally { fx.cleanup(); }
});

test('hooks import no child_process', () => {
  for (const f of ['window-check']) {
    const src = readFileSync(join(PLUGIN_ROOT, 'hooks', `${f}.mjs`), 'utf8');
    assert.ok(!/from 'node:child_process'|require\('child_process'\)/.test(src));
  }
  assert.ok(!/from 'node:child_process'|require\('child_process'\)/.test(readFileSync(join(PLUGIN_ROOT, 'hooks/lib/advisory-a.mjs'), 'utf8')));
});

test('claim: old per-session files are pruned, fresh ones and claim-once stay', () => {
  const fx = makeFixture();
  try {
    assert.equal(claim('chip-check', 'old', 'chip'), true);
    assert.equal(claim('chip-check', 'recent', 'chip'), true);
    const old = stateFilePath('chip-check', 'old');
    const t = (Date.now() - CLAIM_KEEP_MS - 60000) / 1000;
    utimesSync(old, t, t);
    assert.equal(claim('chip-check', 'cur', 'chip'), true);
    assert.equal(claim('chip-check', 'cur', 'chip'), false);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(stateFilePath('chip-check', 'recent')), true);
    assert.equal(claim('chip-check', 'recent', 'chip'), false);
  } finally { fx.cleanup(); }
});
