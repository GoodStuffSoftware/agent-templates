// 0.35.0 fix round, leg F2a: self_review_parity switch scope, window_check resolution, link-check case
// sensitivity, ladder_check one-row-per-problem.
import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync, cpSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import { CHECKS } from '../scripts/checks.mjs';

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

// --- 4 and 9b. window_check resolves only when the file no longer holds an unhidden spawn ---------

test('window_check: an unrelated edit of a flagged file is not a resolution; the fixing edit is, once', () => {
  const fx = makeFixture();
  try {
    const file = join(fx.dir, 'w.js');
    writeFileSync(file, "const { spawn } = require('child_process');\n// note one\nspawn('a', []);\n");
    const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'status-checks.jsonl'));
    const edit = (old_string, new_string) => runHook('hooks/window-check.mjs',
      { session_id: 'wc1', tool_name: 'Edit', tool_input: { file_path: file, old_string, new_string } });
    // Flag it: the edit adds an unhidden spawn.
    edit('// note one', "spawn('b', []);");
    assert.equal(rows().length, 1);
    assert.deepEqual([rows()[0].shown, rows()[0].resolved], [true, false]);
    // An unrelated edit (a comment) leaves the unhidden spawns in place: no resolved row.
    edit('// note one', '// note two');
    assert.equal(rows().length, 1, 'an unrelated edit is not a resolution');
    // Fixing one of two unhidden spawns is not enough either.
    writeFileSync(file, "const { spawn } = require('child_process');\nspawn('a', []);\nspawn('b', []);\n");
    edit("spawn('a', []);", "spawn('a', [], { windowsHide: true });");
    assert.equal(rows().length, 1, 'one unhidden spawn is left');
    // Fixing the last one resolves it.
    writeFileSync(file, "const { spawn } = require('child_process');\nspawn('a', [], { windowsHide: true });\nspawn('b', []);\n");
    edit("spawn('b', []);", "spawn('b', [], { windowsHide: true });");
    assert.equal(rows().length, 2);
    assert.deepEqual([rows()[1].shown, rows()[1].resolved, rows()[1].path_hash], [false, true, rows()[0].path_hash]);
    edit('x', 'y');
    assert.equal(rows().length, 2, 'resolved once');
  } finally { fx.cleanup(); }
});

test('window_check: a Write that hides every spawn resolves; one that still holds an unhidden spawn does not', () => {
  const fx = makeFixture();
  try {
    const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'status-checks.jsonl'));
    const w = (content) => runHook('hooks/window-check.mjs', { session_id: 'wc2', tool_name: 'Write', tool_input: { file_path: 'C:/fake/z.mjs', content } });
    const mod = 'node:child_process';
    w(`import { spawn } from '${mod}';\nspawn('a');\n`);
    assert.equal(rows().length, 1);
    w(`import { spawn } from '${mod}';\nspawn('a', [], { windowsHide: true });\nspawn('b');\n`);
    assert.equal(rows().length, 1, 'the second spawn is still unhidden (and was already flagged once: no new note row)');
    w(`import { spawn } from '${mod}';\nspawn('a', [], { windowsHide: true });\nconst s = 1;\n`);
    assert.equal(rows().length, 2);
    assert.equal(rows()[1].resolved, true);
  } finally { fx.cleanup(); }
});

// --- 5. memory-index: a "(name.md)" link is case-sensitive, [[name]] stays case-insensitive ----------

test('memory-index: a link whose case differs from the file is BROKEN and the file an orphan; [[name]] still matches any case', () => {
  const check = CHECKS.find((c) => c.id === 'memory-index');
  const dir = mkdtempSync(join(tmpdir(), 'ac-memidx-case-'));
  try {
    writeFileSync(join(dir, 'MEMORY.md'), '- [x](Foo.md) - wrong case\n- [y](bar.md) - right case\n- see [[Baz]]\n');
    for (const f of ['foo.md', 'bar.md', 'baz.md']) writeFileSync(join(dir, f), 'n\n');
    const r = check.run({ memoryDir: dir });
    assert.equal(r.status, 'fail');
    assert.deepEqual(r.data.broken, ['Foo.md']);
    assert.deepEqual(r.data.ruleOrphans, ['foo.md']);
    assert.ok(r.findings.some((f) => /BROKEN LINK: Foo\.md .*the file on disk is foo\.md, the case differs/.test(f)), r.findings.join('\n'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('memory-index: an exact-case link in a sub-index is reached; a wrong-case one there is BROKEN', () => {
  const check = CHECKS.find((c) => c.id === 'memory-index');
  const dir = mkdtempSync(join(tmpdir(), 'ac-memidx-case-'));
  try {
    writeFileSync(join(dir, 'MEMORY.md'), '- [t](index_topics.md)\n');
    writeFileSync(join(dir, 'index_topics.md'), '- [a](a.md)\n- [b](B.md)\n');
    for (const f of ['a.md', 'b.md']) writeFileSync(join(dir, f), 'n\n');
    const r = check.run({ memoryDir: dir });
    assert.deepEqual(r.data.broken, ['B.md']);
    assert.deepEqual(r.data.ruleOrphans, ['b.md']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- 6. ladder_check: one unresolved problem is one row per project ---------------------------------

test('ladder-check: an unchanged problem is one row; a changed problem, a clean check, and another project each add one', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, '.claude', 'plugins', 'cache', 'agent-templates', 'agent-companion', 'x');
    for (const d of ['hooks', 'config', 'agents', '.claude-plugin']) cpSync(join(PLUGIN_ROOT, d), join(root, d), { recursive: true });
    const rows = () => {
      const f = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'ladder-check.jsonl');
      return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    };
    const run = (sid, cwd) => spawnSync(process.execPath, [join(root, 'hooks', 'ladder-check.mjs')], {
      windowsHide: true, encoding: 'utf8', input: JSON.stringify({ session_id: sid, cwd, source: 'startup' }), env: { ...process.env }, timeout: 15000,
    });
    const projA = join(dir, 'proj-a');
    const projB = join(dir, 'proj-b');
    const kept = readFileSync(join(root, 'agents', 'ac-browser-opus.md'), 'utf8');
    rmSync(join(root, 'agents', 'ac-browser-opus.md'));
    for (const s of ['s1', 's2', 's3']) {
      const res = run(s, projA);
      assert.match(res.stdout, /is missing/, 'the lead is told every session');
    }
    assert.equal(rows().length, 1, 'three sessions with the same missing rung: one row');
    assert.deepEqual([rows()[0].kind, rows()[0].told], ['missing', true]);
    assert.match(rows()[0].project, /^[0-9a-f]{12}$/, 'a hash, never the path');
    assert.ok(!JSON.stringify(rows()).includes('proj-a'));
    run('s4', projB);
    assert.equal(rows().length, 2, 'another project has its own first row');
    // A different problem set in project A is a changed problem: a new row.
    rmSync(join(root, 'agents', 'ac-browser.md'));
    run('s5', projA);
    assert.equal(rows().length, 3);
    run('s6', projA);
    assert.equal(rows().length, 3, 'still the same problem');
    // Fixed: a clean row, then a recurrence counts again.
    writeFileSync(join(root, 'agents', 'ac-browser-opus.md'), kept);
    cpSync(join(PLUGIN_ROOT, 'agents', 'ac-browser.md'), join(root, 'agents', 'ac-browser.md'));
    run('s7', projA);
    assert.equal(rows().length, 4);
    assert.equal(rows()[3].kind, 'none');
    rmSync(join(root, 'agents', 'ac-browser-opus.md'));
    run('s8', projA);
    assert.equal(rows().length, 5, 'a recurrence after a clean check is new');
    assert.equal(rows()[4].kind, 'missing');
  } finally { cleanup(); }
});
