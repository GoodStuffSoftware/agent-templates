// `resource-queue.mjs run` finds out by itself that a command uses the graphics card and asks for the `gpu` slot too.
// A pretend project on disk: the script reaches the card only through a module in another folder, added with sys.path
// (the shape of the real case). Temporary ledger folders only; the lease and the spawn are fakes.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, classFromCommand } from '../scripts/resource-queue.mjs';
import { loadRules } from '../scripts/lib/resource-rules.mjs';
import { askGpu } from '../scripts/lib/gpu-ask.mjs';
import { winPath } from '../scripts/lib/gpu-command.mjs';
import { gpuJobKey, noteGpuRun } from '../scripts/lib/gpu-jobs.mjs';
import { REENTRY_ENV } from '../scripts/ci-budget.mjs';

delete process.env.CI_LOCAL_LOCK;

const fwd = (p) => p.replace(/\\/g, '/');

/** A pretend project: .git, a script that imports a module from another folder through sys.path, a plain script, a server. */
function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gpu-ask-')));
  const w = (rel, text) => { const p = join(root, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); };
  mkdirSync(join(root, '.git'));
  w('train/run.py', 'import os, sys\nROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nsys.path.insert(0, os.path.join(ROOT, "shared", "engine"))\nimport enginecore\nenginecore.go()\n');
  w('shared/engine/enginecore.py', 'import torch\n\ndef go():\n    model = torch.nn.Linear(2, 2).cuda()\n    return model\n');
  w('train/plain.py', 'print("hello")\n');
  w('train/other.py', 'print("other")\n');
  w('train/serve.py', 'import os, sys\nROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nsys.path.insert(0, os.path.join(ROOT, "shared", "engine"))\nimport webcore\nwebcore.start()\n');
  w('shared/engine/webcore.py', 'import torch\nfrom http.server import HTTPServer\n\ndef start():\n    m = torch.nn.Linear(1, 1).cuda()\n    HTTPServer(("", 8000), None).serve_forever()\n');
  const ledger = join(root, 'ledger'); mkdirSync(ledger);
  return { root, ledger, key: (words, cwd = root) => gpuJobKey({ repo: root.split(/[\\/]/).pop(), words, cwd, root }), done: () => rmSync(root, { recursive: true, force: true }) };
}

/** One `run` through the cli. Returns what was asked of the queue, what was spawned and what was logged. */
async function run(p, args, { classify = () => null, env = {}, inspectLease, askGpu: ask } = {}) {
  const seen = { acquire: null, spawn: null, lines: [], acquired: 0 };
  const lease = { id: '3c'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() {}, checkCleared: () => false };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...env },
    err: (l) => seen.lines.push(l),
    out: () => {},
    rules: loadRules({}),
    classify,
    cwd: p.root,
    ledger: { dir: p.ledger },
    leaseTmp: { on: false },
    startHelper: () => null,
    ...(inspectLease ? { inspectLease } : {}),
    ...(ask ? { askGpu: ask } : {}),
    acquire: async (a) => { seen.acquire = a; seen.acquired += 1; return { ...lease, units: a.box }; },
    spawn: (f, a, o) => {
      seen.spawn = { file: f, args: a, env: o.env };
      const c = new EventEmitter(); c.pid = 5; c.kill = () => {};
      setImmediate(() => c.emit('exit', 0, null));
      return c;
    },
  };
  const code = await cli(['run', ...args], io);
  return { code, ...seen };
}

const PY = 'python';
const askLines = (r) => r.lines.filter((l) => /graphics card/.test(l));

test('the pretend project: a script that reaches the card through a module in another folder asks for gpu, says why, passes the default box unit', async () => {
  const p = project();
  try {
    const r = await run(p, ['--', PY, 'train/run.py']);
    assert.equal(r.code, 0);
    assert.equal(r.acquire.resources.gpu, 1);
    assert.equal(r.acquire.box, 1);
    assert.equal(askLines(r).length, 1);
    assert.match(askLines(r)[0], /run\.py imports enginecore\.py, which moves a model or tensors to the card.*so it also takes the gpu slot/);
    assert.match(askLines(r)[0], /--no-gpu turns the guess off/);
    assert.equal(r.acquire.gpuMemMb, 0);
  } finally { p.done(); }
});

test('a plain script and a plain node --test command ask for nothing and cost no line', async () => {
  const p = project();
  try {
    const a = await run(p, ['--', PY, 'train/plain.py']);
    assert.equal(a.acquire.resources.gpu, undefined);
    assert.equal(askLines(a).length, 0);
    const b = await run(p, ['--', process.execPath, '--test', 'x']);
    assert.equal(b.acquire.resources.gpu, undefined);
    assert.equal(askLines(b).length, 0);
  } finally { p.done(); }
});

test('the check is fast: the pretend project and a plain node --test command (printed for the report)', () => {
  const p = project();
  try {
    const time = (command) => {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < 5; i += 1) askGpu({ command, cwd: p.root, dir: p.ledger, env: {} });
      return Number(process.hrtime.bigint() - t0) / 5e6;
    };
    const proj = time([PY, 'train/run.py']);
    const plain = time([process.execPath, '--test', 'x']);
    console.log(`check time: pretend project ${proj.toFixed(1)} ms, node --test x ${plain.toFixed(1)} ms`);
    assert.ok(proj < 100, `the pretend project took ${proj} ms`);
    assert.ok(plain < 100, `node --test x took ${plain} ms`);
  } finally { p.done(); }
});

// ---------------------------------------------------------------- the key

test('key: the first command that names a script, never a trailing echo; the same line gives the same key every time', () => {
  const p = project();
  try {
    const line = ['cd ' + fwd(p.root) + ' && python train/plain.py && echo done'];
    const k1 = askGpu({ command: line, shell: 'bash', cwd: p.root, dir: p.ledger, env: {} }).key;
    const k2 = askGpu({ command: line, shell: 'bash', cwd: p.root, dir: p.ledger, env: {} }).key;
    assert.equal(k1, k2);
    assert.equal(k1, p.key([PY, 'train/plain.py']));
    assert.doesNotMatch(k1, /\|echo\|/);
    // the scripted command comes first even when housekeeping or a program without a script stands before it
    const k3 = askGpu({ command: ['echo start && node --version && python train/other.py'], shell: 'bash', cwd: p.root, dir: p.ledger, env: {} }).key;
    assert.equal(k3, p.key([PY, 'train/other.py']));
  } finally { p.done(); }
});

test('key: with no script, the first command that is not housekeeping; with nothing but housekeeping, no key', () => {
  const p = project();
  try {
    const a = askGpu({ command: ['cd x && echo go && mytool --fast && echo done'], shell: 'bash', cwd: p.root, dir: p.ledger, env: {} });
    assert.match(a.key, /\|mytool\|$/);
    for (const text of ['echo hi', 'cd sub && echo hi', 'export A=1 && test -f x && true', 'git status && exit 0']) {
      assert.equal(askGpu({ command: [text], shell: 'bash', cwd: p.root, dir: p.ledger, env: {} }).key, null, text);
    }
  } finally { p.done(); }
});

test('a record kept under a trailing echo no longer makes every line that ends in echo a gpu job', async () => {
  const p = project();
  try {
    noteGpuRun(p.ledger, p.key(['echo', 'done']), { memMb: 9000 }); // what the old key remembered
    const r = await run(p, ['--shell', 'bash', '--', 'python train/plain.py && echo done']);
    assert.equal(r.acquire.resources.gpu, undefined);
    assert.equal(askLines(r).length, 0);
  } finally { p.done(); }
});

// ---------------------------------------------------------------- Git Bash paths

test('winPath: /c/x is C:/x on Windows only; other words stay as they are', () => {
  assert.equal(winPath('/c/some/folder', 'win32'), 'C:/some/folder');
  assert.equal(winPath('/d', 'win32'), 'D:/');
  assert.equal(winPath('/usr/bin/python', 'win32'), '/usr/bin/python');
  assert.equal(winPath('train/run.py', 'win32'), 'train/run.py');
  assert.equal(winPath('/c/some/folder', 'linux'), '/c/some/folder');
});

test('cd /c/... && python script from Git Bash finds the script (Windows)', { skip: process.platform !== 'win32' }, async () => {
  const p = project();
  try {
    const bash = (path) => `/${path[0].toLowerCase()}${fwd(path).slice(2)}`;
    const r = await run(p, ['--shell', 'bash', '--', `cd ${bash(p.root)} && python train/run.py && echo done`]);
    assert.equal(r.acquire.resources.gpu, 1, r.lines.join('\n'));
    const direct = await run(p, ['--shell', 'bash', '--', `python ${bash(p.root)}/train/run.py`]);
    assert.equal(direct.acquire.resources.gpu, 1, direct.lines.join('\n'));
  } finally { p.done(); }
});

// ---------------------------------------------------------------- --no-gpu and --gpu-mem

test('--no-gpu with no resource and no class: a guessed class gpu is dropped; the default box unit stays', async () => {
  const p = project();
  try {
    const classify = () => ({ heavy: [{ class: 'gpu' }] });
    const guess = await run(p, ['--', PY, 'train/plain.py'], { classify });
    assert.equal(guess.acquire.cls, 'gpu');
    const r = await run(p, ['--no-gpu', '--', PY, 'train/run.py'], { classify });
    assert.equal(r.acquire.cls, '');
    assert.equal(r.acquire.resources.gpu, undefined);
    assert.equal(r.acquire.box, 1);
    assert.equal(r.lines.some((l) => /sized as class gpu/.test(l)), false);
  } finally { p.done(); }
});

test('--no-gpu keeps a class the caller names, and a guessed class that is not gpu', async () => {
  const p = project();
  try {
    const named = await run(p, ['--no-gpu', '--class', 'gpu', '--', PY, 'train/plain.py']);
    assert.equal(named.acquire.cls, 'gpu');
    const other = await run(p, ['--no-gpu', '--', PY, 'train/plain.py'], { classify: () => ({ heavy: [{ class: 'node-test-full' }] }) });
    assert.equal(other.acquire.cls, 'node-test-full');
  } finally { p.done(); }
});

test('classFromCommand with dropGpu returns null for gpu and says nothing', () => {
  const lines = [];
  const rules = loadRules({});
  const classify = () => ({ heavy: [{ class: 'gpu' }] });
  assert.equal(classFromCommand(['x'], '', rules, { classify, err: (l) => lines.push(l), dropGpu: true }), null);
  assert.deepEqual(lines, []);
  assert.equal(classFromCommand(['x'], '', rules, { classify, err: (l) => lines.push(l) }), 'gpu');
});

test('--no-gpu turns the guess from the command off (no line, no slot)', async () => {
  const p = project();
  try {
    const r = await run(p, ['--no-gpu', '--', PY, 'train/run.py']);
    assert.equal(r.acquire.resources.gpu, undefined);
    assert.equal(askLines(r).length, 0);
  } finally { p.done(); }
});

test('--no-gpu switches the record off too: no slot, no memory, and the run is not added to the history', async () => {
  const p = project();
  try {
    noteGpuRun(p.ledger, p.key([PY, 'train/plain.py']), { memMb: 9400 });
    const r = await run(p, ['--no-gpu', '--', PY, 'train/plain.py']);
    assert.equal(r.acquire.resources.gpu, undefined);
    assert.equal(r.acquire.gpuMemMb ?? 0, 0);
    assert.equal(r.acquire.gpuKey ?? null, null);
    assert.equal(askLines(r).length, 0);
    const plain = await run(p, ['--', PY, 'train/plain.py']);
    assert.match(askLines(plain)[0], /used 9\.2 GB of the graphics card last time/);
    assert.doesNotMatch(askLines(plain)[0], /--no-gpu/); // the line for a job known from its record does not offer --no-gpu as the way out of the guess
  } finally { p.done(); }
});

test('--gpu-mem alone gives gpu and the default box unit, with the size passed on', async () => {
  const p = project();
  try {
    const r = await run(p, ['--gpu-mem', '9G', '--', PY, 'train/plain.py']);
    assert.equal(r.acquire.resources.gpu, 1);
    assert.equal(r.acquire.box, 1);
    assert.equal(r.acquire.gpuMemMb, 9 * 1024);
    const bad = await run(p, ['--gpu-mem', 'lots', '--', PY, 'train/plain.py']).catch((e) => e);
    assert.ok(bad.code === 2 || bad instanceof Error);
  } finally { p.done(); }
});

test('a declared gpu job with a record gets the record\'s need; --gpu-mem wins over the record; no second line', async () => {
  const p = project();
  try {
    noteGpuRun(p.ledger, p.key([PY, 'train/plain.py']), { memMb: 7000 });
    const r = await run(p, ['--resource', 'gpu', '--', PY, 'train/plain.py']);
    assert.equal(r.acquire.resources.gpu, 1);
    assert.equal(r.acquire.gpuMemMb, 7000);
    assert.equal(askLines(r).length, 0);
    const w = await run(p, ['--resource', 'gpu', '--gpu-mem', '3G', '--', PY, 'train/plain.py']);
    assert.equal(w.acquire.gpuMemMb, 3 * 1024);
  } finally { p.done(); }
});

// ---------------------------------------------------------------- what the request keeps

test('a GPU command with --class <other class> keeps the class\'s box units, RAM and limits and only gains gpu', async () => {
  const p = project();
  try {
    const base = await run(p, ['--class', 'node-test-full', '--', PY, 'train/plain.py']);
    const r = await run(p, ['--class', 'node-test-full', '--', PY, 'train/run.py']);
    assert.equal(r.acquire.box, base.acquire.box);
    assert.ok(r.acquire.box > 1);
    assert.equal(r.acquire.ramMb, base.acquire.ramMb);
    assert.equal(r.acquire.cls, 'node-test-full');
    assert.equal(r.acquire.resources.gpu, 1);
    assert.deepEqual({ ...r.acquire.resources, gpu: undefined }, { ...base.acquire.resources, gpu: undefined });
    assert.equal(r.acquire.limits.maxHoldMs, base.acquire.limits.maxHoldMs);
  } finally { p.done(); }
});

test('a GPU command with --resource box:4 --ram 10G keeps its box units and RAM and only gains gpu', async () => {
  const p = project();
  try {
    const base = await run(p, ['--resource', 'box:4', '--ram', '10G', '--', PY, 'train/plain.py']);
    const r = await run(p, ['--resource', 'box:4', '--ram', '10G', '--', PY, 'train/run.py']);
    assert.equal(r.acquire.box, 4);
    assert.equal(r.acquire.ramMb, 10 * 1024);
    assert.equal(r.acquire.resources.gpu, 1);
    assert.equal(base.acquire.resources.gpu, undefined);
    assert.equal(r.acquire.limits.idleMs, base.acquire.limits.idleMs);
  } finally { p.done(); }
});

// ---------------------------------------------------------------- servers, nesting, faults

test('a server is left alone, also when a record exists', async () => {
  const p = project();
  try {
    noteGpuRun(p.ledger, p.key([PY, 'train/serve.py']), { memMb: 5000 });
    const r = await run(p, ['--', PY, 'train/serve.py']);
    assert.equal(r.acquire.resources.gpu, undefined);
    assert.equal(askLines(r).length, 0);
    noteGpuRun(p.ledger, p.key([PY, '-m', 'vllm.entrypoints.openai']), { memMb: 5000 });
    const m = await run(p, ['--', PY, '-m', 'vllm.entrypoints.openai']);
    assert.equal(m.acquire.resources.gpu, undefined);
  } finally { p.done(); }
});

test('a nested run inside a job that holds gpu asks for nothing and does not wait for itself', async () => {
  const p = project();
  try {
    const held = { box: 1, ramMb: 0, resources: { gpu: 1 } };
    const r = await run(p, ['--resource', 'box:1', '--', PY, 'train/run.py'], { env: { [REENTRY_ENV]: 'outer' }, inspectLease: () => held });
    assert.equal(r.acquired, 0, 'no lease asked for');
    assert.ok(r.spawn, 'the command ran');
    assert.ok(r.lines.some((l) => /already held/.test(l)));
  } finally { p.done(); }
});

test('a nested run that needs the card inside a job that holds only the box asks for gpu alone', async () => {
  const p = project();
  try {
    const held = { box: 1, ramMb: 0, resources: {} };
    const r = await run(p, ['--resource', 'box:1', '--', PY, 'train/run.py'], { env: { [REENTRY_ENV]: 'outer' }, inspectLease: () => held });
    assert.equal(r.acquired, 1);
    assert.equal(r.acquire.box, 0);
    assert.equal(r.acquire.resources.gpu, 1);
  } finally { p.done(); }
});

test('an error in the check costs one line and the job runs as asked', async () => {
  const p = project();
  try {
    const r = await run(p, ['--resource', 'box:2', '--', PY, 'train/run.py'], { askGpu: () => { throw new Error('boom'); } });
    assert.equal(r.code, 0);
    assert.ok(r.spawn);
    assert.equal(r.acquire.box, 2);
    assert.equal(r.acquire.resources.gpu, undefined);
    const lines = r.lines.filter((l) => /could not check/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /boom/);
  } finally { p.done(); }
});

test('the key is kept on the request and reaches the acquire call path unchanged', async () => {
  const p = project();
  try {
    const r = await run(p, ['--', PY, 'train/run.py']);
    assert.equal(r.acquire.resources.gpu, 1);
    const direct = askGpu({ command: [PY, 'train/run.py'], cwd: p.root, dir: p.ledger, env: {} });
    assert.equal(direct.key, p.key([PY, 'train/run.py']));
  } finally { p.done(); }
});
