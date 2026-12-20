// Fixes after the 0.36.22 review of the graphics-card command detection (scripts/lib/gpu-command.mjs, scripts/lib/gpu-ask.mjs,
// hooks/lib/resource-gate.mjs): a time bound that holds on big or hostile scripts, no file call on a share or a network drive, and a card
// step sent to the background is left as typed. Each test fails on the code it was written against. Spec: docs/resource-queue.md.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gpuCommand, LIMITS, offDisk, savedDriveKinds, queueStateDir, DRIVE_KINDS_FILE } from '../scripts/lib/gpu-command.mjs';
import { askGpu, saveDriveKinds } from '../scripts/lib/gpu-ask.mjs';
import { classifyCommand, rewriteCommand, gateDecision, backgrounded, scanCommand } from '../hooks/lib/resource-gate.mjs';
import { queueFreeEnv } from './helpers.mjs';

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
function fakeFs(files = {}) {
  const map = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return { exists: (p) => map.has(norm(p)), read: (p) => { const v = map.get(norm(p)); if (v === undefined) throw new Error('ENOENT'); return v; } };
}
/** A file layer that records every call and throws: any touch is a failure. */
function deadFs() {
  const calls = [];
  const touch = (k) => (p) => { calls.push(`${k} ${p}`); throw new Error(`touched ${p}`); };
  return { calls, exists: touch('exists'), read: touch('read'), stat: touch('stat') };
}
const MOVES = 'import torch\nmodel = build()\nmodel.to("cuda")\n';

// ------------------------------------------------------------------ 1. the time bound

const SLACK_MS = 600; // test slack on top of the stated limit; the unbounded code needs seconds
const timed = (fn) => { const t = performance.now(); const r = fn(); return { r, ms: performance.now() - t }; };
const run = (name, text) => gpuCommand(['python', name], { cwd: '/w', limits: LIMITS, ...fakeFs({ [`/w/${name}`]: text }) });

test('time bound: a 240 KB script with 1700 defs is decided within the limit', () => {
  const defs = Array.from({ length: 1700 }, (_, i) => `def f${i}(x):\n    y = f${(i + 1) % 1700}(x) + 1\n    return y\n`).join('\n');
  const text = `import json\n${defs}\n${'# pad\n'.repeat(Math.ceil((240 * 1024 - defs.length) / 6))}`;
  assert.ok(text.length > 230 * 1024 && text.length < 256 * 1024, `fixture is ${text.length} bytes`);
  const { r, ms } = timed(() => run('sdk_gen.py', text));
  assert.equal(r.gpu, false);
  assert.ok(ms < LIMITS.ms + SLACK_MS, `took ${Math.round(ms)} ms`);
});

test('time bound: a 120 KB run of "ui" is decided within the limit', () => {
  const { r, ms } = timed(() => run('ui.py', `import torch\n${'ui'.repeat(60 * 1024)}\n`));
  assert.equal(r.gpu, false);
  assert.ok(ms < LIMITS.ms + SLACK_MS, `took ${Math.round(ms)} ms`);
});

test('time bound: a long run of "(" after a library call is decided within the limit', () => {
  const { r, ms } = timed(() => run('paren.py', `import whisper\nm = load_model(${'('.repeat(100000)}\n`));
  assert.equal(r.gpu, false);
  assert.ok(ms < LIMITS.ms + SLACK_MS, `took ${Math.round(ms)} ms`);
});

test('time bound: answers for ordinary scripts are the ones the unbounded code gave', () => {
  const cases = [
    ['import whisper\nm = whisper.load_model("base", device=pick(1, (2)))\n', false],
    ['import whisper\nm = whisper.load_model("base", device="cpu")\n', false],
    ['import whisper\nm = whisper.load_model(("base"))\n', true],
    ['import whisper\nm = whisper.load_model(name)\nx = f(g(h(1)))\n', true],
    ['import gradio as gr\ndemo = gr.Blocks()\ndemo.queue(max_size=4).launch()\nm.to("cuda")\n', false],
    ['import torch\napp_ui = make()\napp_ui.launch(share=True)\nm.to("cuda")\n', false],
    ['import torch\ndef serve():\n    interface.launch()\ndef main():\n    serve()\nmain()\nm.to("cuda")\n', false],
    ['import torch\ndef helper():\n    return 1\nhelper()\nmodel.to("cuda")\n', true],
    [MOVES, true],
  ];
  for (const [text, gpu] of cases) assert.equal(run('s.py', text).gpu, gpu, text);
});

// ------------------------------------------------------------------ 2. no file call on a share or a network drive

const WIN = { platform: 'win32', driveKind: (d) => (d === 'z' ? 'other' : undefined) };

test('share: a script path or a working folder on a share or a network drive causes no file call', () => {
  const cases = [
    [['python', '\\\\host\\share\\train.py'], 'C:/work'],
    [['python', '//host/share/train.py'], 'C:/work'],
    [['python', 'Z:/train.py'], 'C:/work'],
    [['python', 'train.py'], '//host/share/work'],
    [['python', 'train.py'], '\\\\host\\share\\work'],
    [['python', 'train.py'], 'Z:/work'],
    [['python', '-m', 'pkg.mod'], '//host/share/work'],
    [['python', '-m', 'pkg.mod'], 'Z:/work'],
  ];
  for (const [words, cwd] of cases) {
    const d = deadFs();
    const r = gpuCommand(words, { cwd, read: d.read, stat: d.stat, ...WIN });
    assert.equal(r.gpu, false, `${words.join(' ')} in ${cwd}`);
    assert.deepEqual(d.calls, [], `${words.join(' ')} in ${cwd}`);
  }
});

test('share: a rooted path with no drive letter is judged by the drive the process runs from', () => {
  const seen = [];
  assert.equal(offDisk('/data/x.py', { platform: 'win32', driveKind: (d) => { seen.push(d); return 'other'; } }), true);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^[a-z]$/);
  assert.equal(offDisk('/data/x.py', { platform: 'linux' }), false);
});

test('share: through the hook, the same lines cause no file call and are not queued', () => {
  const lines = [
    ['python //host/share/train.py', 'C:/work'], ["python '\\\\host\\share\\train.py'", 'C:/work'], ['python Z:/train.py', 'C:/work'],
    ['python train.py', '//host/share/work'], ['python train.py', 'Z:/work'], ['python -m pkg.mod', '//host/share/work'],
    ['cd //host/share/w && python train.py', 'C:/work'], ['cd Z:/w && python train.py', 'C:/work'], ['cd w && python train.py', 'Z:/work'],
  ];
  for (const [line, cwd] of lines) {
    const d = deadFs();
    const r = classifyCommand(line, { cwd, exists: d.exists, read: d.read, stat: d.stat, ...WIN });
    assert.equal(r.heavy.length, 0, `${line} in ${cwd}`);
    assert.deepEqual(d.calls.filter((c) => /host|Z:/i.test(c)), [], `${line} in ${cwd}`);
  }
});

test('share: the queue run (askGpu) makes no file call for a share, and gives no job key for it', () => {
  for (const [command, cwd] of [[['python', 'train.py'], '//host/share/work'], [['python', '//host/share/train.py'], 'C:/work'], [['python train.py'], 'Z:/work']]) {
    const d = deadFs();
    const a = askGpu({ command, cwd, dir: '', env: {}, deps: { read: d.read, stat: d.stat, exists: d.exists, ...WIN } });
    assert.equal(a.ask, false);
    assert.deepEqual(d.calls.filter((c) => /host|Z:/i.test(c)), [], `${command.join(' ')} in ${cwd}`);
    if (cwd !== 'C:/work') assert.equal(a.key, null);
  }
});

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'card-hook-')); }

test('drives: the queue saves the fixed drives it finds, at most every 30 minutes, and only on Windows', async () => {
  const dir = tmpDir();
  try {
    let t = 1_000_000;
    let asked = 0;
    const list = async () => { asked += 1; return new Map([['c', 'fixed'], ['d', 'fixed'], ['z', 'other']]); };
    assert.equal(saveDriveKinds(dir, { platform: 'linux', list }), null);
    await saveDriveKinds(dir, { platform: 'win32', list, now: () => t });
    const j = JSON.parse(fs.readFileSync(path.join(dir, DRIVE_KINDS_FILE), 'utf8'));
    assert.deepEqual(j.fixed.sort(), ['c', 'd']);
    assert.equal(saveDriveKinds(dir, { platform: 'win32', list, now: () => t + 29 * 60_000 }), null, 'fresh: not asked again');
    await saveDriveKinds(dir, { platform: 'win32', list, now: () => t + 31 * 60_000 });
    assert.equal(asked, 2);
    await saveDriveKinds(dir, { platform: 'win32', list: async () => null, now: () => t + 90 * 60_000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, DRIVE_KINDS_FILE), 'utf8')).fixed.sort(), ['c', 'd'], 'a lookup that fails keeps what was saved');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('drives: the hook reads a listed fixed drive, skips a drive that is not listed, and ignores an old or broken file', () => {
  const file = (o) => () => (typeof o === 'string' ? o : JSON.stringify(o));
  const at = 5_000_000;
  const known = savedDriveKinds('/state', { read: file({ at, fixed: ['C', 'd'] }), now: () => at + 60_000 });
  assert.equal(known('d'), 'fixed');
  assert.equal(known('D'), 'fixed');
  assert.equal(known('e'), 'other', 'a fresh list that does not name it: known not fixed (offDisk answers as for unknown)');
  assert.equal(savedDriveKinds('/state', { read: file({ at, fixed: ['d'] }), now: () => at + 13 * 3600_000 })('d'), undefined, 'older than the trust window');
  assert.equal(savedDriveKinds('/state', { read: file('{not json'), now: () => at })('d'), undefined);
  assert.equal(savedDriveKinds('/state', { read: () => { throw new Error('ENOENT'); }, now: () => at })('d'), undefined);
  assert.equal(offDisk('E:/x.py', { platform: 'win32', driveKind: known }), true, 'not listed: skipped');
  assert.equal(offDisk('D:/x.py', { platform: 'win32', driveKind: known }), false, 'listed: read');
  const e = { CI_BUDGET_DIR: '/state/dir' };
  assert.equal(queueStateDir(e), '/state/dir');
});

test('drives: a script on a fixed D: drive the queue saved is recognised by the hook and by the run; one on an unlisted drive is not', { skip: process.platform !== 'win32' }, () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, DRIVE_KINDS_FILE), JSON.stringify({ at: Date.now(), fixed: ['c', 'd'] }));
    const files = fakeFs({ 'D:/work/train.py': MOVES, 'E:/work/train.py': MOVES });
    const env = { CI_BUDGET_DIR: dir };
    assert.equal(classifyCommand('python train.py', { cwd: 'D:/work', ...files, env }).heavy.some((h) => h.gpu), true);
    const none = classifyCommand('python train.py', { cwd: 'E:/work', ...files, env });
    assert.equal(none.heavy.length, 0, 'E: is not listed');
    const a = askGpu({ command: ['python', 'train.py'], cwd: 'D:/work', dir, env: {}, deps: { ...files, saveDrives: false } });
    assert.equal(a.ask, true);
    assert.equal(askGpu({ command: ['python', 'train.py'], cwd: 'E:/work', dir, env: {}, deps: { ...files, saveDrives: false } }).ask, false);
    const empty = tmpDir();
    try { assert.equal(classifyCommand('python train.py', { cwd: 'D:/work', ...files, env: { CI_BUDGET_DIR: empty } }).heavy.length, 0, 'nothing saved: skipped'); } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ 3. a card step sent to the background

const FILES = fakeFs({ '/w/train.py': MOVES, '/w/cpu.py': 'x = 1\n' });
const gpuHeavy = (line) => classifyCommand(line, { cwd: '/w', ...FILES }).heavy.filter((h) => h.gpu);

test('background: a card step ended by a lone & is left as typed, in every position', () => {
  for (const line of [
    'python train.py &', 'nohup python train.py > out.log 2>&1 &', 'nohup python train.py &', 'setsid python train.py &', 'echo a && python train.py &',
    'cat x | python train.py &', 'python train.py || echo failed &', '(python train.py &)', '(python train.py) &', 'python train.py > o.log 2>&1 & echo started',
    'bash -c "python train.py &"', 'nohup bash -c "python train.py" &', 'python train.py |& tee log &',
  ]) assert.deepEqual(gpuHeavy(line), [], line);
});

test('background: && , 2>&1, &> and a step before ; stay card jobs', () => {
  for (const line of [
    'python train.py', 'python train.py && echo done', 'python train.py 2>&1 | tee log', 'python train.py &> out.log', 'python train.py > o.log 2>&1',
    'python train.py ; echo hi &', 'echo hi & python train.py',
  ]) assert.equal(gpuHeavy(line).length, 1, line);
});

test('background: `python train.py & wait` holds until the job ends, so it is a card job and the whole line goes through the queue', async () => {
  for (const line of ['python train.py & wait', 'python train.py & wait $!', 'python train.py &\nwait', 'python train.py & python train.py & wait']) assert.ok(gpuHeavy(line).length >= 1, line);
  const d = await gateDecision('python train.py & wait', { cwd: '/w', ...FILES, mode: 'rewrite', env: queueFreeEnv() });
  assert.equal(d.action, 'rewrite');
  assert.match(d.command, /--class gpu .*-- 'python train.py & wait'$/);
});

test('background: a backgrounded card step beside a heavy step gets no note about the card', async () => {
  const d = await gateDecision('python train.py & npm test', { cwd: '/w', ...FILES, mode: 'rewrite', env: queueFreeEnv() });
  assert.ok(!/graphics card|GPU/i.test(d.text ?? ''), d.text);
  assert.ok(!/--class gpu/.test(d.command ?? ''), d.command);
  const none = await gateDecision('nohup python train.py > out.log 2>&1 &', { cwd: '/w', ...FILES, mode: 'rewrite', env: queueFreeEnv() });
  assert.equal(none.action, 'none');
  assert.equal(none.text, undefined);
});

test('background: backgrounded() reads the line the way the shell does', () => {
  const at = (line, k) => backgrounded(line, scanCommand(line).segments, k);
  assert.equal(at('a &', 0), true);
  assert.equal(at('a && b &', 0), true);
  assert.equal(at('a | b &', 0), true);
  assert.equal(at('a ; b &', 0), false);
  assert.equal(at('a 2>&1', 0), false);
  assert.equal(at('a &> f', 0), false);
  assert.equal(at('a && b', 0), false);
  assert.equal(at('a & wait', 0), false);
});

test('background: the queue run (askGpu) does not ask for the card for a backgrounded step, and does for `& wait`', () => {
  const ask = (line) => askGpu({ command: [line], shell: 'bash', cwd: '/w', dir: '', env: {}, deps: { ...FILES, platform: 'linux' } });
  assert.equal(ask('nohup python train.py > out.log 2>&1 &').ask, false);
  assert.equal(ask('python train.py &').ask, false);
  assert.equal(ask('python train.py').ask, true);
  assert.equal(ask('python train.py & wait').ask, true);
  assert.equal(ask('python train.py 2>&1 | tee log').ask, true);
});

// ------------------------------------------------------------------ 2b. a cd folder on D: is looked at unless a fresh saved list shows it is not a fixed disk

function listDir(fixed, at = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-hook-list-'));
  if (fixed) fs.writeFileSync(path.join(dir, DRIVE_KINDS_FILE), JSON.stringify({ fixed, at }));
  return dir;
}

function cdCalls(line, cwd, env, via) {
  const calls = [];
  const exists = (p) => { calls.push(String(p)); return true; };
  const deps = { cwd, exists, read: () => { throw new Error('read'); }, stat: () => { throw new Error('stat'); }, platform: 'win32', env };
  const r = classifyCommand(line, deps);
  if (via === 'rewrite') {
    const f = scanCommand(line);
    // rewriteCommand reads the saved list itself (its context carries no driveKind)
    rewriteCommand(line, r.heavy, f.flags, '/x/rq.mjs', (cs) => cs[0], 'bash', () => 8, () => 4, { cwd, env, exists, platform: 'win32' });
  }
  return calls.filter((c) => /^[A-Z]:|host/i.test(c) && !/^C:/i.test(c));
}

for (const via of ['classify', 'rewrite']) {
  test(`share: cd to D: (${via}) is looked at with no list, with a list naming D:, and not with a fresh list without it`, () => {
    const dirs = [listDir(null), listDir(['c', 'd']), listDir(['c']), listDir(['c'], Date.now() - 24 * 3600 * 1000), listDir(['c', 'd'], Date.now() - 24 * 3600 * 1000)];
    try {
      const line = 'cd D:/repo && npx vitest run';
      const seen = dirs.map((d) => cdCalls(line, 'C:/work', { CI_BUDGET_DIR: d }, via).length > 0);
      assert.deepEqual(seen, [true, true, false, true, true], 'no list, listed, fresh without D, old list without D, old list with D');
      for (const d of dirs) assert.deepEqual(cdCalls('cd //host/share/w && npx vitest run', 'C:/work', { CI_BUDGET_DIR: d }, via), [], 'a share is never touched');
      assert.deepEqual(cdCalls('cd Z:/w && npx vitest run', 'C:/work', { CI_BUDGET_DIR: dirs[2] }, via), [], 'Z: is not in the fresh list');
      assert.deepEqual(cdCalls('cd w && npx vitest run', 'Z:/work', { CI_BUDGET_DIR: dirs[2] }, via), [], 'a start folder on Z:');
    } finally { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
  });
}
