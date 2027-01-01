// Read cap for subagents (hooks/read-cap.mjs): a subagent's Read with no limit on a long text file is capped and the agent is told how
// to read the rest, in the same reply (PreToolUse updatedInput + additionalContext, no permissionDecision).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { hooksConfig } from './lib/registrations.mjs';

// These cases are written against a 300 line cap; the shipped default is covered in shipped-defaults.test.mjs.
process.env.CLAUDE_PLUGIN_OPTION_READ_CAP_LINES = '300';

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

function read(fx, input, { agent = true, env = {}, extra = {} } = {}) {
  return runHook('hooks/read-cap.mjs', {
    session_id: 'sess-cap', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: input,
    ...(agent ? { agent_id: 'agent-cap-1', agent_type: 'general-purpose' } : {}), ...extra,
  }, { env });
}

test('a subagent Read of a 1000-line file with no limit is capped to 300 and told the line count and how to read on', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), lines(1000));
    const r = read(fx, { file_path: 'big.txt' });
    const o = r.json.hookSpecificOutput;
    assert.equal(o.hookEventName, 'PreToolUse');
    assert.deepEqual(o.updatedInput, { file_path: 'big.txt', limit: 300 });
    assert.equal(o.permissionDecision, undefined, 'no decision: a permission prompt is never skipped');
    assert.match(o.additionalContext, /big\.txt has 1000 lines/);
    assert.match(o.additionalContext, /lines 1-300 \(limit 300\)/);
    assert.match(o.additionalContext, /offset=301/);
    assert.match(o.additionalContext, /grep -n/);
  } finally { fx.cleanup(); }
});

test('an offset is kept; the cap applies only while more than the cap remains; other input fields are carried over', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), lines(1000));
    const a = read(fx, { file_path: 'big.txt', offset: 500 }).json.hookSpecificOutput;
    assert.deepEqual(a.updatedInput, { file_path: 'big.txt', offset: 500, limit: 300 });
    assert.match(a.additionalContext, /lines 500-799/);
    assert.match(a.additionalContext, /offset=800/);
    const b = read(fx, { file_path: 'big.txt', offset: 701 });
    assert.equal(b.stdout.trim(), '', '300 lines remain: not capped');
  } finally { fx.cleanup(); }
});

test('untouched: main thread, a Read with a limit, a short file, images, PDFs, notebooks, binary, missing, garbage input', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), lines(1000));
    writeFileSync(join(fx.dir, 'small.txt'), lines(300));
    writeFileSync(join(fx.dir, 'nonl.txt'), lines(300).trimEnd());
    writeFileSync(join(fx.dir, 'big.png'), lines(1000));
    writeFileSync(join(fx.dir, 'big.pdf'), lines(1000));
    writeFileSync(join(fx.dir, 'big.ipynb'), lines(1000));
    writeFileSync(join(fx.dir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(lines(1000))]));
    const quiet = (input, o) => assert.equal(read(fx, input, o).stdout.trim(), '', JSON.stringify(input));
    quiet({ file_path: 'big.txt' }, { agent: false });
    quiet({ file_path: 'big.txt', limit: 2000 });
    quiet({ file_path: 'big.txt', pages: '1-2' });
    quiet({ file_path: 'small.txt' });
    quiet({ file_path: 'nonl.txt' });
    quiet({ file_path: 'big.png' });
    quiet({ file_path: 'big.pdf' });
    quiet({ file_path: 'big.ipynb' });
    quiet({ file_path: 'blob.bin' });
    quiet({ file_path: 'missing.txt' });
    quiet({ file_path: 'big.txt' }, { extra: { session_id: 'served:abc' } });
    const r = runHook('hooks/read-cap.mjs', undefined);
    assert.equal(r.status, 0, 'garbage stdin fails open');
  } finally { fx.cleanup(); }
});

test('a last line without a newline counts as a line (301 lines are capped)', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'n301.txt'), lines(301).trimEnd());
    assert.match(read(fx, { file_path: 'n301.txt' }).json.hookSpecificOutput.additionalContext, /has 301 lines/);
  } finally { fx.cleanup(); }
});

test('allow_large: true passes a big file through uncapped; false or absent does not', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), lines(1000));
    assert.equal(read(fx, { file_path: 'big.txt', allow_large: true }).stdout.trim(), '');
    assert.deepEqual(read(fx, { file_path: 'big.txt', allow_large: false }).json.hookSpecificOutput.updatedInput.limit, 300);
  } finally { fx.cleanup(); }
});

test('line counting by indexOf: exact counts across chunk boundaries, CRLF, and a blank-line-only tail', () => {
  const fx = makeFixture();
  try {
    // 200000 short lines (> one 64 KB chunk many times over): the count must be exact
    writeFileSync(join(fx.dir, 'long.txt'), lines(200000));
    assert.match(read(fx, { file_path: 'long.txt' }).json.hookSpecificOutput.additionalContext, /has 200000 lines/);
    writeFileSync(join(fx.dir, 'crlf.txt'), lines(400).replace(/\n/g, '\r\n'));
    assert.match(read(fx, { file_path: 'crlf.txt' }).json.hookSpecificOutput.additionalContext, /has 400 lines/);
    writeFileSync(join(fx.dir, 'blank.txt'), lines(300) + '\n\n');
    assert.match(read(fx, { file_path: 'blank.txt' }).json.hookSpecificOutput.additionalContext, /has 302 lines/);
  } finally { fx.cleanup(); }
});

test('options: read_cap=false turns it off (env), read_cap_lines changes the threshold', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'mid.txt'), lines(500));
    assert.equal(read(fx, { file_path: 'mid.txt' }, { env: { CLAUDE_PLUGIN_OPTION_READ_CAP: '0' } }).stdout.trim(), '');
    assert.equal(read(fx, { file_path: 'mid.txt' }, { env: { CLAUDE_PLUGIN_OPTION_READ_CAP_LINES: '600' } }).stdout.trim(), '');
    const o = read(fx, { file_path: 'mid.txt' }, { env: { CLAUDE_PLUGIN_OPTION_READ_CAP_LINES: '100' } }).json.hookSpecificOutput;
    assert.equal(o.updatedInput.limit, 100);
    assert.match(o.additionalContext, /has 500 lines/);
  } finally { fx.cleanup(); }
});

test('registered beside read-dedupe on the Read matcher, with the options declared', () => {
  const hooks = hooksConfig();
  const block = { hooks: hooks.hooks.PreToolUse.filter((b) => b.matcher === '^Read$').flatMap((b) => b.hooks) };
  assert.ok(block.hooks.some((h) => h.args.some((a) => a.endsWith('hooks/read-cap.mjs'))));
  const cfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  assert.equal(cfg.read_cap.default, true);
  assert.equal(cfg.read_cap_lines.default, 700);
  assert.equal(cfg.interrupted_worker_notice.default, true);
});

// --- telemetry rows (0.35.0) ---------------------------------------------------------------------------------------

const tel = (fx, name) => {
  try { return readFileSync(join(fx.stateDir, 'telemetry', name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

test('telemetry: a capped Read writes one read-cap row; an uncapped Read and the main thread write none; the reply is unchanged', () => {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), lines(1000));
    writeFileSync(join(fx.dir, 'small.txt'), lines(10));
    assert.equal(read(fx, { file_path: 'small.txt' }).stdout.trim(), '');
    assert.equal(read(fx, { file_path: 'big.txt' }, { agent: false }).stdout.trim(), '');
    assert.equal(tel(fx, 'read-cap.jsonl').length, 0, 'no row on the non-firing paths');
    const o = read(fx, { file_path: 'big.txt' }).json.hookSpecificOutput;
    assert.deepEqual(o.updatedInput, { file_path: 'big.txt', limit: 300 });
    const rows = tel(fx, 'read-cap.jsonl');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session_id, 'sess-cap');
    assert.equal(rows[0].agent_id, 'agent-cap-1');
    assert.match(rows[0].path_hash, /^[0-9a-f]{12}$/);
    assert.equal(rows[0].file_lines, 1000);
    assert.equal(rows[0].capped_to, 300);
    assert.ok(!JSON.stringify(rows[0]).includes('big.txt'), 'the path itself is never written');
  } finally { fx.cleanup(); }
});
