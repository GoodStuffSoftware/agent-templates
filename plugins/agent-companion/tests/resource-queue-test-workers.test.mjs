// cpu.testWorkers: the formula, the vitest flag (text and argv forms), the gate's rewrite, and `run` with a fake lease and
// a fake spawn. No real vitest runs.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { cli } from '../scripts/resource-queue.mjs';
import { loadRules } from '../scripts/lib/resource-rules.mjs';
import { testWorkers, testWorkersRule, testWorkersInputs, inheritedWorkers } from '../scripts/lib/test-workers.mjs';
import { withVitestWorkers, withVitestWorkersArgv, classifyCommand, rewriteCommand } from '../hooks/lib/resource-gate.mjs';

delete process.env.CI_LOCAL_LOCK;

// ---- the formula (32 cores, reserve 4, floor 4: the ceiling is 28) ----
test('formula: a calm machine keeps close to full speed', () => {
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 1, leaseSum: 0 }), 27);
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 0, leaseSum: 0 }), 28);
});

test('formula: a busy machine gets what is left; the larger of busy and lease sum counts', () => {
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 16, leaseSum: 6 }), 12);
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 5, leaseSum: 18 }), 10);
});

test('formula: with no fresh sample the lease sum alone is used', () => {
  assert.equal(testWorkers({ cores: 32, box: 8, busy: null, leaseSum: 10 }), 18);
  assert.equal(testWorkers({ cores: 32, box: 8, busy: null, leaseSum: 0 }), 28);
});

test('formula: never below the floor or the lease box; a small machine takes the lower bound', () => {
  assert.equal(testWorkers({ cores: 32, box: 2, busy: 30, leaseSum: 0 }), 4);
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 30, leaseSum: 0 }), 8);
  assert.equal(testWorkers({ cores: 6, box: 1, busy: 0, leaseSum: 0 }), 4);
  assert.equal(testWorkers({ cores: 32, box: 8, busy: 10, leaseSum: 0, reserve: 8, floor: 6 }), 14);
});

test('rule defaults and the switch', () => {
  assert.deepEqual(testWorkersRule({}), { enabled: true, reserve: 4, floor: 4 });
  assert.equal(testWorkersRule({ cpu: { testWorkers: { enabled: false } } }).enabled, false);
  assert.deepEqual(testWorkersRule(loadRules({})), { enabled: true, reserve: 4, floor: 4 });
  assert.equal(inheritedWorkers('12'), 12);
  assert.equal(inheritedWorkers('x'), 0);
  assert.equal(inheritedWorkers(undefined), 0);
});

test('inputs: other live leases count max(measured, charged); own lease, dead and stale holders do not; stale sample is dropped', () => {
  const status = {
    dir: '/ledger', machine: { cores: 32 },
    resources: [{ name: 'box', holders: [
      { id: 'me', units: 8, charged: 8 },
      { id: 'a', units: 8, charged: 8, measured: { cpu: 12, fresh: true, warm: true } },
      { id: 'b', units: 4, charged: 4, measured: { cpu: 20, fresh: false } },
      { id: 'c', units: 6, charged: 6, alive: false },
      { id: 'd', units: 6, charged: 6, stale: 'dead' },
    ] }],
  };
  const sample = (ts, ewma) => () => JSON.stringify({ v: 1, ts, busy: ewma, ewma });
  const fresh = testWorkersInputs(status, { ownId: 'me', now: 100_000, readFile: sample(90_000, 9.5) });
  assert.deepEqual(fresh, { cores: 32, busy: 9.5, leaseSum: 16 });
  const old = testWorkersInputs(status, { ownId: 'me', now: 100_000, readFile: sample(10_000, 9.5) });
  assert.equal(old.busy, null);
  const none = testWorkersInputs(status, { ownId: 'me', now: 100_000, readFile: () => { throw new Error('ENOENT'); } });
  assert.equal(none.busy, null);
});

// ---- the flag ----
const ENV_FLAG = '${AC_TEST_WORKERS:+--maxWorkers="$AC_TEST_WORKERS"}';

test('withVitestWorkers: plain vitest and npx vitest runs get the flag; the gate form reads the env where the command runs', () => {
  assert.equal(withVitestWorkers('npx vitest run src', 'bash', 8), 'npx vitest run --maxWorkers=8 src');
  assert.equal(withVitestWorkers('vitest', 'bash', 8), 'vitest --maxWorkers=8');
  assert.equal(withVitestWorkers('CI=1 pnpm exec vitest run', 'cmd', 8), 'CI=1 pnpm exec vitest run --maxWorkers=8');
  assert.equal(withVitestWorkers('npx vitest run src', 'bash', 'env'), `npx vitest run ${ENV_FLAG} src`);
  assert.match(withVitestWorkers('vitest run', 'powershell', 'env'), /^vitest run \$\(if \(\$env:AC_TEST_WORKERS\) \{ "--maxWorkers=\$env:AC_TEST_WORKERS" \}\)$/);
  assert.equal(withVitestWorkers('vitest run', 'cmd', 'env'), 'vitest run', 'cmd.exe cannot expand a default: no flag');
});

test('withVitestWorkers: every command that fixes its own workers or is not a plain run is returned unchanged', () => {
  for (const c of [
    'npx vitest run --maxWorkers=2', 'vitest --max-workers 3', 'vitest run --no-file-parallelism', 'vitest run --fileParallelism=false',
    'vitest run --fileParallelism false', 'vitest watch', 'vitest --watch', 'vitest bench', 'vitest run --ui', 'npm test', 'npm run test',
    'VITEST_MAX_WORKERS=2 vitest run', 'VITEST_MIN_WORKERS=2 vitest run', 'node script.mjs vitest', 'echo vitest',
  ]) assert.equal(withVitestWorkers(c, 'bash', 8), c, c);
  assert.equal(withVitestWorkers('vitest run', 'bash', 0), 'vitest run');
  for (const a of [['vitest', '--maxWorkers=2'], ['vitest', 'watch'], ['vitest', 'bench'], ['npm', 'test'], ['node', 'a.mjs']]) {
    assert.equal(withVitestWorkersArgv(a, 8), a, a.join(' '));
  }
  assert.deepEqual(withVitestWorkersArgv(['npx', 'vitest', 'run', 'a'], 6), ['npx', 'vitest', 'run', '--maxWorkers=6', 'a']);
  assert.deepEqual(withVitestWorkersArgv(['vitest', 'src'], 6), ['vitest', '--maxWorkers=6', 'src']);
});

test('the gate adds the env-driven flag to a vitest segment and nothing to other commands', () => {
  const env = { cwd: '/w', exists: () => false, read: () => { throw new Error('ENOENT'); } };
  const rewrite = (c, fn) => {
    const { heavy, flags } = classifyCommand(c, env);
    return rewriteCommand(c, heavy, flags, 'LAUNCH', (cs) => cs[0], 'bash', () => 8, fn);
  };
  assert.ok(rewrite('npx vitest run', () => 'env').includes(`'npx vitest run ${ENV_FLAG}'`));
  assert.ok(rewrite('npx vitest run src/a/', () => 'env').includes(ENV_FLAG));
  assert.doesNotMatch(rewrite('npx vitest run', () => 0), /maxWorkers/);
  assert.doesNotMatch(rewrite('npx vitest run', null), /maxWorkers/);
  assert.doesNotMatch(rewrite('npm test', () => 'env'), /maxWorkers/);
  assert.doesNotMatch(rewrite('npx vitest run --maxWorkers=2', () => 'env'), /AC_TEST_WORKERS/);
});

// ---- run with a fake lease and a fake spawn ----
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
async function run(args, { env = {}, rules = loadRules({}), input, units = null, held = null, onAcquire = null, files = new Map(), vitestCwd = '/work/app' } = {}) {
  const seen = { acquire: null, spawn: null, inputCalls: [], noted: [] };
  const env0 = { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...env };
  const lease = { id: '3c'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() {}, checkCleared: () => false, noteTestWorkers: (n) => { seen.noted.push(n); } };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...env },
    cwd: vitestCwd, vitestCtx: { exists: (p) => files.has(norm(p)), read: (p) => { const v = files.get(norm(p)); if (v === undefined) throw new Error('ENOENT'); return v; } },
    err: () => {}, out: () => {}, rules, leaseTmp: { on: false }, startHelper: () => null,
    testWorkersInput: input ? (a) => { seen.inputCalls.push(a); return typeof input === 'function' ? input(seen) : input; } : () => ({ cores: 32, busy: null, leaseSum: 0 }),
    acquire: async (a) => { seen.acquire = a; if (onAcquire) await onAcquire(); return { ...lease, off: env0.RESOURCE_QUEUE === '0', units: units ?? a.box }; },
    spawn: (f, a, o) => {
      seen.spawn = { file: f, args: a, env: o.env };
      const c = new EventEmitter(); c.pid = 5; c.kill = () => {};
      setImmediate(() => c.emit('exit', 0, null));
      return c;
    },
    ...(held ? { inspectLease: () => held } : {}),
  };
  const code = await cli(['run', ...args], io);
  return { code, ...seen };
}

const NODE = process.execPath;

test('inputs: a lease that is not yet warm counts its largest of charge, fresh reading and expected cpu', () => {
  const sum = (h) => testWorkersInputs({ dir: '/l', machine: { cores: 32 }, resources: [{ name: 'box', holders: [h] }] }, { ownId: 'me', readFile: () => { throw new Error('x'); } }).leaseSum;
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: null, expected: { cpu: 20, ramMb: 0 } }), 20, 'just started, with expected');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: null, expected: null }), 8, 'just started, no expected');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: { cpu: 15, fresh: true, warm: false }, expected: { cpu: 12, ramMb: 0 } }), 15, 'fresh but not warm');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: { cpu: 3, fresh: true, warm: true }, expected: { cpu: 20, ramMb: 0 } }), 8, 'warm and fresh: measured vs charged only');
});

test('run: a run that waited gets the number from its grant, not from before the wait', async () => {
  const machine = { cores: 32, busy: 1, leaseSum: 0 }; // calm when the run joined the queue
  const r = await run(['--resource', 'box:8', '--', 'npx', 'vitest', 'run', 'src'], {
    onAcquire: async () => { Object.assign(machine, { busy: 16, leaseSum: 6 }); }, // busy by the time it is granted
    input: () => ({ ...machine }),
  });
  assert.equal(r.spawn.env.AC_TEST_WORKERS, '12');
  assert.ok(r.spawn.args.includes('--maxWorkers=12'), r.spawn.args.join(' '));
  assert.equal(r.inputCalls.length, 1);
  assert.equal(r.inputCalls[0].ownId, '3c'.repeat(6));
});

test('run: calm machine, no fresh sample and floor cases reach the child', async () => {
  const calm = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.equal(calm.spawn.env.AC_TEST_WORKERS, '27');
  const nosample = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { input: { cores: 32, busy: null, leaseSum: 10 } });
  assert.equal(nosample.spawn.env.AC_TEST_WORKERS, '18');
  const floor = await run(['--resource', 'box:2', '--', 'vitest', 'run'], { input: { cores: 32, busy: 31, leaseSum: 0 } });
  assert.equal(floor.spawn.env.AC_TEST_WORKERS, '4');
  assert.ok(floor.spawn.args.includes('--maxWorkers=4'));
});

test('run: commands that fix their workers, watch, bench or are not vitest keep their argv', async () => {
  for (const cmd of [['vitest', 'run', '--maxWorkers=2'], ['vitest', 'run', '--no-file-parallelism'], ['vitest', 'watch'], ['vitest', 'bench'], ['npm', 'test'], [NODE, 'script.mjs']]) {
    const r = await run(['--resource', 'box:8', '--', ...cmd]);
    assert.equal(r.spawn.args.some((a) => /^--maxWorkers=\d+$/.test(a) && !cmd.includes(a)), false, cmd.join(' '));
  }
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run', '--no-file-parallelism']);
  assert.equal(r.spawn.args.filter((a) => /maxWorkers/i.test(a)).length, 0);
});

test('run: VITEST_MAX_WORKERS is never set, and an inherited one is not touched', async () => {
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run']);
  assert.equal('VITEST_MAX_WORKERS' in r.spawn.env, false);
  assert.ok(r.spawn.env.AC_TEST_WORKERS);
});

test('run: enabled false exports nothing and adds no flag', async () => {
  const rules = loadRules({});
  rules.cpu = { ...(rules.cpu ?? {}), testWorkers: { enabled: false } };
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { rules });
  assert.equal('AC_TEST_WORKERS' in r.spawn.env, false);
  assert.equal(r.spawn.args.some((a) => /maxWorkers/i.test(a)), false);
  assert.equal(r.inputCalls.length, 0);
});

test('run: queue off exports nothing and adds no flag', async () => {
  const r = await run(['--', 'vitest', 'run'], { env: { RESOURCE_QUEUE: '0' } });
  assert.equal('AC_TEST_WORKERS' in r.spawn.env, false);
  assert.equal(r.spawn.args.some((a) => /maxWorkers/i.test(a)), false);
});

test('run: a named-resource-only request exports nothing', async () => {
  const r = await run(['--resource', 'app-e2e:1', '--', 'vitest', 'run']);
  assert.equal('AC_TEST_WORKERS' in r.spawn.env, false);
});

test('run: a failing input reader leaves the run unsized and untouched', async () => {
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { input: () => { throw new Error('boom'); } });
  assert.equal(r.code, 0);
  assert.equal('AC_TEST_WORKERS' in r.spawn.env, false);
  assert.equal(r.spawn.args.some((a) => /maxWorkers/i.test(a)), false);
});

test('run: a nested run keeps the outer value, reads nothing, and uses it for the flag', async () => {
  const r = await run(['--resource', 'box:2', '--', 'vitest', 'run'], {
    env: { AC_TEST_WORKERS: '9', AC_RESOURCE_LEASE: 'ab'.repeat(6) },
    held: { id: 'ab'.repeat(6), pid: 1, box: 8, resources: {}, ramMb: 0 },
    input: () => { throw new Error('must not be read'); },
  });
  assert.equal(r.inputCalls.length, 0);
  assert.equal(r.spawn.env.AC_TEST_WORKERS, '9');
  assert.ok(r.spawn.args.includes('--maxWorkers=9'), r.spawn.args.join(' '));
});
