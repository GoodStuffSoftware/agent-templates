// Shell reads and the outline (0.31.65; the per-file read budget was retired in 0.36.22): the parser and rules (unit), then the hooks run as the harness
// runs them. Rules and reasoning: hooks/lib/read-shell.mjs, hooks/lib/read-dedupe.mjs (decide, decideShell), hooks/bash-read.mjs.
// Names in fixtures are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf } from './helpers.mjs';
import { parseShellRead, resolveRange, isOutputFile, outlineOf, outlineKind, countLinesIn, mayBeShellRead } from '../hooks/lib/read-shell.mjs';
import { decide, decideShell, invalidate, record } from '../hooks/lib/read-dedupe.mjs';

// These cases are written against a 300 line cap; the shipped default is covered in shipped-defaults.test.mjs.
process.env.CLAUDE_PLUGIN_OPTION_READ_CAP_LINES = '300';
// A whole-file `cat` of a file big enough for an outline needs a cap above its length.
const NO_CAP = { CLAUDE_PLUGIN_OPTION_READ_CAP_LINES: '700' };

// --- unit: parseShellRead -----------------------------------------------------

const P = (c) => parseShellRead(c);

test('parse: the plain read forms', () => {
  assert.equal(P("sed -n '10,40p' src/widget.mjs").file, 'src/widget.mjs');
  assert.equal(P("sed -n '10,40p' src/widget.mjs").a, 10);
  assert.equal(P("sed -n '10,40p' src/widget.mjs").b, 40);
  assert.equal(P('cat src/widget.mjs').file, 'src/widget.mjs');
  assert.equal(P('head -n 50 src/widget.mjs').file, 'src/widget.mjs');
  assert.equal(P('head -50 src/widget.mjs').file, 'src/widget.mjs');
  assert.equal(P('tail -n 30 src/widget.mjs').file, 'src/widget.mjs');
  assert.equal(P('Get-Content src/widget.mjs').file, 'src/widget.mjs');
  assert.equal(P('Get-Content src/widget.mjs -TotalCount 20').file, 'src/widget.mjs');
  assert.equal(P("awk 'NR>=5&&NR<=9' src/widget.mjs").file, 'src/widget.mjs');
  assert.equal(P('cat "src/with space.mjs"').file, 'src/with space.mjs');
});

test('parse: piped into head/tail/Select-Object/grep -n "" is still one read', () => {
  assert.equal(P("sed -n '1,200p' f.mjs | head -50").file, 'f.mjs');
  assert.equal(P('cat f.mjs | tail -n 20').file, 'f.mjs');
  assert.equal(P('Get-Content f.mjs | Select-Object -First 30').file, 'f.mjs');
  assert.equal(P("cat f.mjs | grep -n ''").file, 'f.mjs');
});

test('parse: not a plain read -> null (search, redirect, several files, follow, glob, chains)', () => {
  for (const c of [
    'cat f.mjs | grep foo',
    "sed -n '1,9p' f.mjs | grep -n widget",
    'grep -n foo f.mjs',
    'rg foo f.mjs',
    'cat f.mjs > out.txt',
    'cat f.mjs >> out.txt',
    'cat a.mjs b.mjs',
    'tail -f f.mjs',
    'cat src/*.mjs',
    'cat f.mjs && echo done',
    'cat f.mjs; ls',
    'cat $(echo f.mjs)',
    'cat <<EOF\nhi\nEOF',
    'echo hello',
    'ls -la',
    '',
  ]) assert.equal(P(c), null, c);
  assert.equal(mayBeShellRead('echo hello'), false);
  assert.equal(mayBeShellRead(undefined), false);
});

test('resolveRange: forms and clamping', () => {
  assert.deepEqual(resolveRange(P("sed -n '10,40p' f"), 100), [10, 40]);
  assert.deepEqual(resolveRange(P("sed -n '10,400p' f"), 100), [10, 100]);
  assert.deepEqual(resolveRange(P('cat f'), 80), [1, 80]);
  assert.deepEqual(resolveRange(P('head -n 20 f'), 80), [1, 20]);
  assert.deepEqual(resolveRange(P('tail -n 20 f'), 80), [61, 80]);
  assert.deepEqual(resolveRange(P("sed -n '10,60p' f | head -5"), 100), [10, 14]);
  assert.deepEqual(resolveRange(P("sed -n '10,60p' f | tail -5"), 100), [56, 60]);
  assert.equal(resolveRange(P("sed -n '200,300p' f"), 100), null);
  assert.equal(resolveRange(null, 100), null);
});

test('isOutputFile: logs, tool output and tmp directories; not source', () => {
  for (const f of ['run.log', 'logs/a.LOG', 'out/test.out', 'tmp/x.txt', 'a/temp/b.mjs', 'job-stdout.txt', 'test-output.json', 'img.png', 'x.lock']) assert.equal(isOutputFile(f), true, f);
  for (const f of ['src/widget.mjs', 'README.md', 'hooks/lib/read-shell.mjs', 'docs/output-format.md']) assert.equal(isOutputFile(f), false, f);
});

// --- unit: outline ------------------------------------------------------------

test('outline: one case per kind, with line numbers', () => {
  const js = 'import x from "y";\nexport function alpha() {}\nexport async function beta() {}\nclass Gizmo {}\nexport const gamma = (a) => a;\nexport const LIMIT = 5;\nconst inner = 3;\n';
  const o = outlineOf(js, 'a.mjs');
  assert.match(o, /alpha\(\):2/);
  assert.match(o, /beta\(\):3/);
  assert.match(o, /class Gizmo:4/);
  assert.match(o, /gamma\(\):5/);
  assert.match(o, /export LIMIT:6/);
  assert.doesNotMatch(o, /inner/);
  assert.match(outlineOf('def foo():\n  pass\nclass Bar:\n  def m(self): pass\n', 'a.py'), /foo\(\):1, class Bar:3/);
  assert.match(outlineOf('# Title\ntext\n```\n# not heading\n```\n## Part\n', 'a.md'), /# Title:1, ## Part:6/);
  assert.doesNotMatch(outlineOf('# Title\n```\n# not heading\n```\n', 'a.md'), /not heading/);
  assert.match(outlineOf('setup() {\n  :\n}\nfunction other {\n}\n', 'a.sh'), /setup\(\):1, other\(\):4/);
  assert.match(outlineOf('function Do-Thing {\n}\nfunction Other {\n}\n', 'a.ps1'), /Do-Thing\(\):1, Other\(\):3/);
});

test('outline: at most 1500 chars and says how many more; empty when nothing found or kind unknown', () => {
  const text = Array.from({ length: 400 }, (_, i) => `export function fn${String(i).padStart(4, '0')}Handler() {}`).join('\n');
  const o = outlineOf(text, 'big.mjs');
  assert.ok(o.length <= 1500, `len ${o.length}`);
  assert.match(o, /\+\d+ more$/);
  assert.equal(outlineOf('nothing here\n', 'a.mjs'), '');
  assert.equal(outlineOf('function a() {}\n', 'a.txt'), '');
  assert.equal(outlineKind('a.json'), '');
  assert.equal(outlineKind('A.TS'), 'js');
  assert.equal(countLinesIn('a\nb\nc'), 3);
  assert.equal(countLinesIn('a\nb\n'), 2);
});

// --- unit: decide / decideShell ------------------------------------------

const STAT = { mtimeMs: 1000, size: 60000 };
const blank = () => ({ v: 1, agents: {}, pending: {} });
function shell(state, a, b, extra = {}) {
  return decideShell(state, { agent: 'w', pk: 'k', a, b, total: 1000, stat: STAT, now: 5000, ...extra }).value;
}

test('decideShell: covered big repeat denied, small one allowed; a changed file forgets', () => {
  const s = blank();
  assert.equal(shell(s, 1, 100).action, 'allow');
  assert.equal(shell(s, 1, 100).reason, 'covered');
  assert.equal(shell(s, 1, 100).action, 'retry');
  assert.equal(shell(s, 5, 6).action, 'allow', 'est under 2000 chars');
  const s2 = blank();
  shell(s2, 1, 100);
  assert.equal(shell(s2, 1, 100, { stat: { ...STAT, mtimeMs: 2000 } }).action, 'allow', 'changed on disk');
});

test('decideShell: cap denies a long span; a read of any number of new lines is not refused for its size', () => {
  const c = shell(blank(), 1, 500, { cap: 300 });
  assert.equal(c.action, 'deny');
  assert.equal(c.reason, 'cap');
  const s = blank();
  for (const [a, b] of [[1, 250], [251, 500], [501, 750], [751, 1000]]) {
    const v = shell(s, a, b);
    assert.equal(v.action, 'allow', `${a}-${b}`);
    assert.equal(v.nudge, undefined);
  }
});

test('decideShell: a shell read and a Read share one ledger', () => {
  const s = blank();
  const input = { file_path: 'x', offset: 1, limit: 350 };
  assert.equal(decide(s, { agent: 'w', pk: 'k', input, stat: STAT, now: 5000 }).value.action, 'allow');
  const resp = { type: 'text', file: { filePath: 'x', content: Array.from({ length: 350 }, () => 'a'.repeat(60)).join('\n'), numLines: 350, startLine: 1, totalLines: 1000 } };
  record(s, { agent: 'w', pk: 'k', input, response: resp, stat: STAT, now: 5000 });
  assert.equal(shell(s, 351, 400).action, 'allow');
  assert.equal(shell(s, 401, 450).action, 'allow'); // 400 lines read by Read and shell together: new lines still run
  const r = decide(s, { agent: 'w', pk: 'k', input: { file_path: 'x', offset: 500, limit: 20 }, stat: STAT, now: 5001 }).value;
  assert.equal(r.action, 'allow');
  assert.equal(r.budget, undefined);
  assert.equal(shell(s, 401, 450).reason, 'covered', 'a repeat of a covered read is still refused');
  invalidate(s, { agent: 'w', pk: 'k' });
  assert.equal(shell(s, 401, 450).action, 'allow', 'after an edit the ledger is cleared');
});

// --- hooks as the harness runs them --------------------------------------------

function withFx(fn) {
  const fx = makeFixture();
  try { return fn(fx); } finally { fx.cleanup(); }
}
function makeFile(fx, name, lines, cpl = 60, fn) {
  const f = join(fx.dir, name);
  mkdirSync(join(f, '..'), { recursive: true });
  writeFileSync(f, Array.from({ length: lines }, (_, i) => (fn ? fn(i) : String(i + 1).padStart(4, '0')).padEnd(cpl, 'x')).join('\n') + '\n');
  return f;
}
const sh = (fx, command, { agent = 'agent-1', env = {}, tool = 'Bash', sid = 's1' } = {}) => runHook('hooks/bash-read.mjs', {
  session_id: sid, cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command },
  ...(agent ? { agent_id: agent, agent_type: 'x' } : {}),
}, { env });
const rd = (fx, file, offset, limit, { agent = 'agent-1', env = {}, sid = 's1' } = {}) => runHook('hooks/read-dedupe.mjs', {
  session_id: sid, cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: file, offset, limit },
  ...(agent ? { agent_id: agent, agent_type: 'x' } : {}),
}, { args: ['--event', 'pre'], env });
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const context = (r) => r.json?.hookSpecificOutput?.additionalContext || '';

test('hook: a repeated covered shell read is denied naming Read(file_path, offset, limit); repeating it runs', () => withFx((fx) => {
  makeFile(fx, 'src/widget.mjs', 300);
  assert.equal(sh(fx, "sed -n '1,100p' src/widget.mjs").stdout.trim(), '');
  const d = sh(fx, "sed -n '10,90p' src/widget.mjs");
  assert.equal(decisionOf(d.json), 'deny');
  assert.match(reason(d), /Read\(file_path="src\/widget\.mjs", offset=10, limit=81\)/);
  assert.notEqual(decisionOf(sh(fx, "sed -n '10,90p' src/widget.mjs").json), 'deny', 'identical repeat runs');
}));

test('hook: cap deny names the Read call; cat of a long file is over the cap', () => withFx((fx) => {
  makeFile(fx, 'src/long.mjs', 350);
  const d = sh(fx, 'cat src/long.mjs');
  assert.equal(decisionOf(d.json), 'deny');
  assert.match(reason(d), /Read\(file_path="src\/long\.mjs", offset=1, limit=300\)/);
}));

test('hook: a read that used to be refused for the lines already read now runs, in the shell and in Read', () => withFx((fx) => {
  const f = makeFile(fx, 'src/big.mjs', 900);
  const w = (a, b) => sh(fx, `sed -n '${a},${b}p' src/big.mjs`);
  for (const [a, b] of [[1, 100], [101, 200], [201, 310], [311, 400], [401, 450]]) {
    const r = w(a, b);
    assert.notEqual(decisionOf(r.json), 'deny', `${a}-${b}`);
    assert.doesNotMatch(context(r), /read budget/);
  }
  const r = rd(fx, f, 500, 20);
  assert.notEqual(decisionOf(r.json), 'deny');
  assert.doesNotMatch(context(r), /read budget/);
}));

test('hook: untouched cases - main thread, grep pipelines, logs, outside the repo, non-reads, binaries', () => withFx((fx) => {
  makeFile(fx, 'src/widget.mjs', 300);
  makeFile(fx, 'logs/run.log', 300);
  makeFile(fx, 'tmp/scratch.txt', 300);
  writeFileSync(join(fx.dir, 'blob.dat'), Buffer.concat([Buffer.from([0, 1, 2, 3]), Buffer.alloc(20000, 65)]));
  for (let i = 0; i < 3; i += 1) {
    assert.equal(sh(fx, "sed -n '1,100p' src/widget.mjs", { agent: '' }).stdout.trim(), '', 'main thread');
    assert.equal(sh(fx, 'cat src/widget.mjs | grep -n foo').stdout.trim(), '', 'grep pipeline');
    assert.equal(sh(fx, 'grep -n foo src/widget.mjs').stdout.trim(), '', 'grep search');
    assert.equal(sh(fx, "sed -n '1,100p' logs/run.log").stdout.trim(), '', 'log');
    assert.equal(sh(fx, "sed -n '1,100p' tmp/scratch.txt").stdout.trim(), '', 'tmp dir');
    assert.equal(sh(fx, "sed -n '1,100p' blob.dat").stdout.trim(), '', 'binary');
    assert.equal(sh(fx, "sed -n '1,100p' ../../outside-the-repo.mjs").stdout.trim(), '', 'outside');
    assert.equal(sh(fx, 'echo hello').stdout.trim(), '', 'not a read');
  }
}));

test('hook: the first whole-file read of a file over 400 lines carries an outline, once; a small file does not', () => withFx((fx) => {
  makeFile(fx, 'src/big.mjs', 500, 60, (i) => (i % 50 === 0 ? `export function task${i}() {}` : `// line ${i}`));
  makeFile(fx, 'src/small.mjs', 60, 60, (i) => `export function tiny${i}() {}`);
  const o = context(sh(fx, 'cat src/big.mjs', { env: NO_CAP }));
  assert.match(o, /outline of src\/big\.mjs \(500 lines/);
  assert.match(o, /task0\(\):1/);
  assert.match(o, /task50\(\):51/);
  assert.ok(o.length < 1800);
  assert.equal(context(sh(fx, 'cat src/small.mjs', { env: NO_CAP })), '');
}));

test('hook: a ranged shell read gets no outline, first or repeat, and the covered repeat is still refused', () => withFx((fx) => {
  makeFile(fx, 'src/big.mjs', 500, 60, (i) => (i % 50 === 0 ? `export function task${i}() {}` : `// line ${i}`));
  assert.equal(context(sh(fx, "sed -n '1,40p' src/big.mjs")), '');
  const d = sh(fx, "sed -n '1,40p' src/big.mjs");
  assert.equal(decisionOf(d.json), 'deny');
  assert.doesNotMatch(reason(d), /outline of/);
}));

test('hook: a repeat whole-file shell read is denied and carries the outline', () => withFx((fx) => {
  makeFile(fx, 'src/big.mjs', 500, 60, (i) => (i % 50 === 0 ? `export function task${i}() {}` : `// line ${i}`));
  sh(fx, 'cat src/big.mjs', { env: NO_CAP });
  const d = sh(fx, 'cat src/big.mjs', { env: NO_CAP });
  assert.equal(decisionOf(d.json), 'deny');
  assert.match(reason(d), /outline of src\/big\.mjs \(500 lines/);
}));

test('hook: the Read hook outlines a whole-file read and its refused repeat, never a range; subagent only', () => withFx((fx) => {
  const f = makeFile(fx, 'src/big.mjs', 500, 60, (i) => (i % 50 === 0 ? `export function task${i}() {}` : `// line ${i}`));
  assert.equal(context(rd(fx, f, undefined, undefined, { agent: '' })), '', 'main thread');
  assert.equal(context(rd(fx, f, 1, 40)), '', 'ranged first read');
  assert.match(context(rd(fx, f)), /task0\(\):1/);
  runHook('hooks/read-dedupe.mjs', {
    session_id: 's1', cwd: fx.dir, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: f }, agent_id: 'agent-1', agent_type: 'x',
    tool_response: { type: 'text', file: { filePath: f, content: readFileSync(f, 'utf8'), numLines: 500, startLine: 1, totalLines: 500 } },
  }, { args: ['--event', 'post'] });
  const ranged = rd(fx, f, 41, 40);
  assert.equal(decisionOf(ranged.json), 'deny', 'a covered ranged reread is still refused');
  assert.doesNotMatch(reason(ranged), /outline of/);
  const whole = rd(fx, f);
  assert.equal(decisionOf(whole.json), 'deny');
  assert.match(reason(whole), /task0\(\):1/);
}));

test('hook: the retired read_budget options left in a config change nothing', () => withFx((fx) => {
  makeFile(fx, 'src/big.mjs', 900);
  const old = { CLAUDE_PLUGIN_OPTION_READ_BUDGET: '1', CLAUDE_PLUGIN_OPTION_READ_BUDGET_LINES: '100' };
  const r1 = sh(fx, "sed -n '1,100p' src/big.mjs", { env: old, sid: 'old' });
  const r2 = sh(fx, "sed -n '101,150p' src/big.mjs", { env: old, sid: 'old' });
  for (const r of [r1, r2]) {
    assert.notEqual(decisionOf(r.json), 'deny');
    assert.equal(r.stderr.trim(), '');
  }
}));

test('hook: PowerShell tool and Get-Content go through the same path', () => withFx((fx) => {
  makeFile(fx, 'src/widget.mjs', 200);
  assert.equal(sh(fx, 'Get-Content src/widget.mjs -TotalCount 100', { tool: 'PowerShell' }).stdout.trim(), '');
  const d = sh(fx, 'Get-Content src/widget.mjs -TotalCount 100', { tool: 'PowerShell' });
  assert.equal(decisionOf(d.json), 'deny');
  assert.match(reason(d), /Read\(file_path="src\/widget\.mjs", offset=1, limit=100\)/);
}));

// --- review round 1 (0.31.65): outline survives a denied first read ---

test('decideShell: a denied first read leaves the outline for the next whole-file read that runs; a range never takes it', () => {
  const s = blank();
  const d = shell(s, 1, 1000, { cap: 300, bigLines: 800 });
  assert.equal(d.action, 'deny');
  assert.equal(d.outline, undefined);
  assert.equal(shell(s, 1, 100, { bigLines: 800 }).outline, undefined, 'ranged');
  assert.equal(shell(s, 1, 1000, { bigLines: 800 }).outline, true, 'the next allowed whole-file read carries it');
});

test('hook: a cat denied for its length does not use up the outline; the Read that follows carries it', () => withFx((fx) => {
  const f = makeFile(fx, 'src/big.mjs', 800, 60, (i) => (i % 50 === 0 ? `export function task${i}() {}` : `// line ${i}`));
  const d = sh(fx, 'cat src/big.mjs');
  assert.equal(decisionOf(d.json), 'deny');
  assert.match(context(rd(fx, f)), /outline of .*big\.mjs/);
}));
