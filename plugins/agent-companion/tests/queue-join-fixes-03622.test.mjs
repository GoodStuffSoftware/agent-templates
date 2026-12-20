// Last fixes of the 0.36.22 queue and card work, found in review after the three fix branches were joined:
// the card history tells commands of one launcher apart, --no-gpu leaves the history alone, askGpu stays within its time on a huge
// command line, the drive lookup starts only from `run`, a pause file dated ahead is not a pause, and the --max-wait 0 text is true.
// Each test fails on the code it was written against. Temporary folders only.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { askGpu, ASK_MS } from '../scripts/lib/gpu-ask.mjs';
import { noteGpuRun, gpuJobKey, GPU_JOBS_FILE } from '../scripts/lib/gpu-jobs.mjs';
import { gpuView } from '../scripts/lib/gpu-side.mjs';
import { cli } from '../scripts/resource-queue.mjs';
import { loadRules } from '../scripts/lib/resource-rules.mjs';

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'join-fix-')));
  fs.mkdirSync(path.join(root, '.git'));
  const ledger = path.join(root, 'ledger');
  fs.mkdirSync(ledger);
  return { root, ledger, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const ask = (p, line, extra = {}) => askGpu({ command: line.split(' '), cwd: p.root, dir: p.ledger, env: {}, ...extra });
const used = (p, line, mb) => assert.ok(noteGpuRun(p.ledger, ask(p, line).key, { memMb: mb }));

// ------------------------------------------------------------------ 1. the history tells commands of one launcher apart

test('history: a card run of one pytest path does not hold a run of another path; the same command is still known', () => {
  const p = project();
  try {
    used(p, 'pytest tests/test_gpu.py', 6144);
    assert.equal(ask(p, 'pytest tests/test_gpu.py').ask, true, 'the same command again');
    assert.equal(ask(p, 'pytest tests/test_gpu.py').needMb, 6144);
    const other = ask(p, 'pytest tests/test_unit.py');
    assert.equal(other.ask, false);
    assert.equal(other.needMb, 0);
  } finally { p.done(); }
});

test('history: after npm run train, neither npm test nor npm run lint asks for the card', () => {
  const p = project();
  try {
    used(p, 'npm run train', 9000);
    assert.equal(ask(p, 'npm run train').ask, true);
    assert.equal(ask(p, 'npm run train --epochs 3').ask, true, 'options do not make another job');
    assert.equal(ask(p, 'npm test').ask, false);
    assert.equal(ask(p, 'npm run lint').ask, false);
  } finally { p.done(); }
});

test('history: python -m pytest and a make target are told apart by their arguments as well', () => {
  const p = project();
  try {
    used(p, 'python -m pytest tests/test_gpu.py', 5000);
    assert.equal(ask(p, 'python -m pytest tests/test_unit.py').ask, false);
    used(p, 'make train', 5000);
    assert.equal(ask(p, 'make train').ask, true);
    assert.equal(ask(p, 'make lint').ask, false);
  } finally { p.done(); }
});

test('history: an old entry that holds only the launcher is ignored, without an error', () => {
  const p = project();
  try {
    const repo = path.basename(p.root).toLowerCase();
    fs.writeFileSync(path.join(p.ledger, GPU_JOBS_FILE), JSON.stringify({ v: 1, jobs: { [`${repo}|pytest|`]: { runs: 3, used: [6000, 6100], last: [6000, 6100], seen: Date.now() }, [`${repo}|npm|`]: { runs: 1, used: [9000], last: [9000], seen: Date.now() } } }));
    for (const line of ['pytest tests/test_unit.py', 'pytest', 'npm test']) {
      const r = ask(p, line);
      assert.equal(r.ask, false, line);
      assert.equal(r.needMb, 0, line);
    }
  } finally { p.done(); }
});

test('history: programs that are not launchers keep their old key (the program name alone)', () => {
  const key = (words) => gpuJobKey({ repo: 'proj', words, cwd: 'C:/work/proj' });
  assert.equal(key(['ffmpeg', '-i', 'a.mp4', 'b.mp4']), key(['ffmpeg', '-i', 'c.mp4', 'd.mp4']));
  assert.equal(key(['python', 'train.py', '--a']), 'proj|python|train.py');
});

// ------------------------------------------------------------------ 2. --no-gpu

test('--no-gpu: never asks for the card, whatever the history says, and gives no key to add to the history', () => {
  const p = project();
  try {
    used(p, 'pytest tests/test_gpu.py', 6144);
    const r = ask(p, 'pytest tests/test_gpu.py', { noGpu: true });
    assert.equal(r.ask, false);
    assert.equal(r.needMb, 0);
    assert.equal(r.key, null, 'no key: the run is not added to the history');
    assert.equal(ask(p, 'pytest tests/test_gpu.py').ask, true, 'a run without --no-gpu still is');
  } finally { p.done(); }
});

// ------------------------------------------------------------------ 3. a huge command line

const SLACK_MS = 600;

test('time: a 100 KB command line of thousands of echo steps, in a folder with no .git above it, is answered near the stated time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'join-fix-bare-'));
  try {
    let calls = 0;
    const line = Array.from({ length: 9000 }, (_, i) => `echo step${i}`).join('; ');
    assert.ok(line.length > 100 * 1024);
    const t = performance.now();
    const r = askGpu({ command: [line], shell: 'bash', cwd: dir, dir: '', env: {}, deps: { exists: (q) => { calls += 1; return fs.existsSync(q); } } });
    const ms = performance.now() - t;
    assert.equal(r.ask, false);
    assert.ok(ms < ASK_MS + SLACK_MS, `took ${Math.round(ms)} ms`);
    assert.ok(calls < 200, `${calls} file calls: each folder is looked up once`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('time: 100 KB of `cd sub;` steps (a new folder at every step) stops at the limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'join-fix-bare-'));
  try {
    const line = `${'cd sub; '.repeat(13000)}echo done`;
    assert.ok(line.length > 100 * 1024);
    const t = performance.now();
    const r = askGpu({ command: [line], shell: 'bash', cwd: dir, dir: '', env: {} });
    const ms = performance.now() - t;
    assert.equal(r.ask, false);
    assert.ok(ms < ASK_MS + SLACK_MS, `took ${Math.round(ms)} ms`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('time: out of time, the answer is the hook\'s: nothing asked and nothing remembered', () => {
  const p = project();
  try {
    used(p, 'pytest tests/test_gpu.py', 6144);
    let t = 0;
    const r = askGpu({ command: ['pytest', 'tests/test_gpu.py'], cwd: p.root, dir: p.ledger, env: {}, now: () => { t += ASK_MS; return t; } });
    assert.equal(r.ask, false);
    assert.equal(r.key, null);
  } finally { p.done(); }
});

// ------------------------------------------------------------------ 4. the drive lookup

test('drives: askGpu starts no lookup of drive types unless the caller says so; `run` says so', { skip: process.platform !== 'win32' }, async () => {
  const p = project();
  try {
    let lists = 0;
    const listDrives = async () => { lists += 1; return new Map([['C:', 'fixed']]); };
    ask(p, 'python train.py', { deps: { listDrives } });
    await new Promise((r) => setImmediate(r));
    assert.equal(lists, 0, 'a plain call');
    ask(p, 'python train.py', { saveDrives: true, deps: { listDrives } });
    await new Promise((r) => setImmediate(r));
    assert.equal(lists, 1, 'asked by the caller');
  } finally { p.done(); }
});

test('drives: the run command passes saveDrives: true to askGpu', async () => {
  const p = project();
  try {
    let got = null;
    const lease = { id: '3c'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() {}, checkCleared: () => false };
    const io = {
      env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, out: () => {}, rules: loadRules({}), classify: () => null, cwd: p.root, ledger: { dir: p.ledger },
      leaseTmp: { on: false }, startHelper: () => null,
      askGpu: (a) => { got = a; return { ask: false, key: null, needMb: 0 }; },
      acquire: async (a) => ({ ...lease, units: a.box }),
      spawn: () => { const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; },
    };
    assert.equal(await cli(['run', '--', 'python', 'x.py'], io), 0);
    assert.equal(got.saveDrives, true);
  } finally { p.done(); }
});

// ------------------------------------------------------------------ 5. a pause file dated ahead

test('pause file: a record dated an hour ahead of the clock is not a pause; one a second ahead still is', () => {
  const now = 1_000_000_000;
  const rec = (at) => ({ at, phase: 'paused', pausedSince: now - 1000, pausedMs: 5000 });
  assert.equal(gpuView(rec(now - 1000), now).phase, 'paused');
  assert.equal(gpuView(rec(now + 1000), now).phase, 'paused');
  assert.equal(gpuView(rec(now + 3600_000), now).phase, 'running');
});

// ------------------------------------------------------------------ 6. the text says what the code does

const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
test('text: the help and the doc say a job waiting for a one-at-a-time slot or the card still waits with --max-wait 0, and that only named runs start one at a time', () => {
  const doc = fs.readFileSync(path.join(root, 'docs', 'resource-queue.md'), 'utf8');
  const code = fs.readFileSync(path.join(root, 'scripts', 'resource-queue.mjs'), 'utf8');
  assert.match(code, /--max-wait <s> \(0: no wait[^)]*graphics card, still waits\)/);
  assert.match(doc, /--max-wait 0` means no wait[^)]*graphics card still waits\)/);
  assert.match(doc, /Full runs past the bound all start at once; only named `run` requests start one at a time/);
});
