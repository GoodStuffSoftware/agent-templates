// `resource-queue.mjs run` sizes a hand-wrapped command: with no --resource, --class or --bind-pid the gate's
// classifier picks the class, and a `node --test` run gets --test-concurrency equal to its box. Fake lease, fake spawn.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { cli, classFromCommand } from '../scripts/resource-queue.mjs';
import { loadRules } from '../scripts/lib/resource-rules.mjs';
import { withTestConcurrencyArgv, nodeTestFileCount } from '../hooks/lib/resource-gate.mjs';

delete process.env.CI_LOCAL_LOCK;

const files = (n) => Array.from({ length: n }, (_, i) => `tests/f${i}.test.mjs`);

/** One `run` through the cli: returns what was asked of the queue, what was spawned and what was logged. */
async function run(args, { classify, env = {} } = {}) {
  const seen = { acquire: null, spawn: null, lines: [] };
  const lease = { id: '2b'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() {}, checkCleared: () => false };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...env },
    err: (l) => seen.lines.push(l),
    out: () => {},
    rules: loadRules({}),
    classify,
    leaseTmp: { on: false },
    startHelper: () => null,
    acquire: async (a) => { seen.acquire = a; return { ...lease, units: a.box }; },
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

const concurrencyArgs = (r) => r.spawn.args.filter((a) => a.startsWith('--test-concurrency'));

test('run with 9 test files and no flags: class node-test-full, box 8, --test-concurrency=8, one log line', async () => {
  const r = await run(['--', process.execPath, '--test', ...files(9)]);
  assert.equal(r.code, 0);
  assert.equal(r.acquire.cls, 'node-test-full');
  assert.equal(r.acquire.box, 8);
  assert.deepEqual(concurrencyArgs(r), ['--test-concurrency=8']);
  assert.equal(r.spawn.args[r.spawn.args.indexOf('--test') + 1], '--test-concurrency=8');
  assert.equal(r.lines.filter((l) => /sized as class node-test-full \(box 8\)/.test(l)).length, 1);
});

test('an explicit --resource box:2 keeps box 2 and gets --test-concurrency=2', async () => {
  const r = await run(['--resource', 'box:2', '--', process.execPath, '--test', ...files(9)]);
  assert.equal(r.acquire.box, 2);
  assert.equal(r.acquire.cls, '');
  assert.deepEqual(concurrencyArgs(r), ['--test-concurrency=2']);
  assert.equal(r.lines.some((l) => /sized as class/.test(l)), false);
});

test('an existing --test-concurrency is left alone', async () => {
  const r = await run(['--', process.execPath, '--test', '--test-concurrency=3', ...files(9)]);
  assert.deepEqual(concurrencyArgs(r), ['--test-concurrency=3']);
  assert.equal(r.acquire.box, 8, 'still sized by class');
});

test('a plain node script stays box 1 with its argv unchanged', async () => {
  const r = await run(['--', process.execPath, 'script.mjs', 'a']);
  assert.equal(r.acquire.box, 1);
  assert.equal(r.acquire.cls, '');
  assert.deepEqual(r.spawn.args, ['script.mjs', 'a']);
  assert.equal(r.lines.some((l) => /sized as class/.test(l)), false);
});

test('a classifier that throws falls back to box 1', async () => {
  const r = await run(['--', process.execPath, '--test', ...files(9)], { classify: () => { throw new Error('boom'); } });
  assert.equal(r.code, 0);
  assert.equal(r.acquire.box, 1);
  assert.deepEqual(concurrencyArgs(r), ['--test-concurrency=1']);
});

test('--shell bash text: class from the text, flag after --test', async () => {
  const text = `node --test ${files(9).join(' ')}`;
  const r = await run(['--shell', 'bash', '--', text], { env: process.env.CLAUDE_CODE_GIT_BASH_PATH ? { CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH } : {} });
  if (r.code === 127) return; // no bash on this machine
  assert.equal(r.acquire.cls, 'node-test-full');
  assert.match(r.spawn.env.AC_RQ_COMMAND, /^node --test --test-concurrency="\$\{AC_RESOURCE_BOX:-8\}" tests\/f0/);
});

test('the label of a many-file node --test names the count', async () => {
  const r = await run(['--', process.execPath, '--test', ...files(415)]);
  assert.equal(r.acquire.label, 'node --test (415 files)');
  const few = await run(['--', process.execPath, '--test', ...files(3)]);
  assert.notEqual(few.acquire.label, 'node --test (3 files)');
});

test('classFromCommand: unknown class or no heavy result gives null', () => {
  const rules = loadRules({});
  assert.equal(classFromCommand(['node', 'a.mjs'], '', rules), null);
  assert.equal(classFromCommand(['node', 'a.mjs'], '', rules, { classify: () => ({ heavy: [{ class: 'nope' }] }) }), null);
});

test('withTestConcurrencyArgv: flag after --test, value flags skipped, no --test, already set', () => {
  assert.deepEqual(withTestConcurrencyArgv(['node', '--test', 'a.test.mjs'], 4), ['node', '--test', '--test-concurrency=4', 'a.test.mjs']);
  assert.deepEqual(withTestConcurrencyArgv(['node', '--import', 'x.mjs', '--test', 'a'], 2), ['node', '--import', 'x.mjs', '--test', '--test-concurrency=2', 'a']);
  assert.deepEqual(withTestConcurrencyArgv(['node', '--import', '--test', '--test', 'a'], 2), ['node', '--import', '--test', '--test', '--test-concurrency=2', 'a']);
  const none = ['node', 'script.mjs', '--test'];
  assert.equal(withTestConcurrencyArgv(none, 8), none);
  const set = ['node', '--test', '--test-concurrency', '3', 'a'];
  assert.equal(withTestConcurrencyArgv(set, 8), set);
  const eq = ['node', '--test', '--test-concurrency=3'];
  assert.equal(withTestConcurrencyArgv(eq, 8), eq);
  const npm = ['npm', 'test'];
  assert.equal(withTestConcurrencyArgv(npm, 8), npm);
  assert.equal(withTestConcurrencyArgv(['node', '--test'], 0).length, 2);
});

test('nodeTestFileCount counts named files only', () => {
  assert.equal(nodeTestFileCount(['node', '--test', '--test-reporter', 'spec', 'a', 'b']), 2);
  assert.equal(nodeTestFileCount(['node', 'x.mjs']), 0);
});
