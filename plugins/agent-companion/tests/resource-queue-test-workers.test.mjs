// cpu.testWorkers: the formula, the vitest flag (text and argv forms), the gate's rewrite, and `run` with a fake lease and
// a fake spawn. No real vitest runs.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resourceStatus } from '../scripts/ci-budget.mjs';
import { makeWorld, baseRules } from './resource-queue-world.mjs';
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

// ---- the project's own vitest limits, browser runs, minimums (the review's findings 1, 2 and 4) ----
const fakeFs = (files) => {
  const m = new Map(Object.entries(files));
  return { exists: (p) => m.has(norm(p)), read: (p) => { const v = m.get(norm(p)); if (v === undefined) throw new Error('ENOENT'); return v; } };
};
const ctxOf = (files, cwd = '/work/app', env = {}) => ({ cwd, env, ...fakeFs(files) });
const FLAGGED = '--maxWorkers=8';
const flag = (cmd, files = {}, cwd = '/work/app', env = {}) => withVitestWorkers(cmd, 'bash', 8, ctxOf(files, cwd, env));

test('config: no config file at all keeps the flag; a config with no limit of its own keeps it too', () => {
  assert.ok(flag('npx vitest run').includes(FLAGGED));
  assert.ok(flag('npx vitest run', { '/work/app/vitest.config.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { globals: true, environment: 'node' } });" }).includes(FLAGGED));
  assert.ok(flag('npx vitest run', { '/work/app/vite.config.mjs': 'export default { plugins: [] };' }).includes(FLAGGED));
});

test('config: every limit the project can set in its config rules the flag out', () => {
  for (const word of ['maxWorkers: 1', 'minWorkers: 1', 'maxThreads: 2', 'minThreads: 1', 'maxForks: 2', 'minForks: 1', 'poolOptions: { forks: { singleFork: true } }', 'singleFork: true', "pool: 'vmThreads'", 'singleThread: true', 'fileParallelism: false', 'browser: { enabled: true }', 'maxWorkers: Number(process.env.AC_TEST_WORKERS) || undefined']) {
    const text = `export default { test: { ${word} } };`;
    const c = 'npx vitest run';
    assert.equal(flag(c, { '/work/app/vitest.config.ts': text }), c, word);
  }
});

test('config: it is found the way vitest finds it: --config, --root, the default names, folders above', () => {
  const limit = 'export default { test: { maxWorkers: 1 } };';
  const c = 'npx vitest run';
  assert.equal(flag(c, { '/work/vitest.config.ts': limit }), c, 'a config in a folder above');
  assert.equal(flag(c, { '/work/app/vite.config.js': limit }), c, 'vite.config is read too');
  assert.equal(flag(`${c} --config ci/vt.config.ts`, { '/work/app/ci/vt.config.ts': limit }), `${c} --config ci/vt.config.ts`, '--config');
  assert.equal(flag(`${c} -c ci/vt.config.ts`, { '/work/app/ci/vt.config.ts': limit }), `${c} -c ci/vt.config.ts`, '-c');
  assert.ok(flag(`${c} --config ci/vt.config.ts`, { '/work/app/ci/vt.config.ts': 'export default {};', '/work/app/vitest.config.ts': limit }).includes(FLAGGED), 'an explicit config replaces the default one');
  assert.equal(flag(`${c} --root pkg`, { '/work/app/pkg': '', '/work/app/pkg/vitest.config.ts': limit }), `${c} --root pkg`, '--root');
  assert.equal(flag(`${c} -r pkg`, { '/work/app/pkg': '', '/work/app/pkg/vitest.config.ts': limit }), `${c} -r pkg`, '-r');
  assert.ok(flag(`${c} --root pkg`, { '/work/app/vitest.config.ts': limit, '/work/app/pkg': '', '/work/app/pkg/vitest.config.ts': 'export default {};' }).includes(FLAGGED), 'the root, not the cwd, picks the config');
  assert.equal(flag(`${c} --config nope.ts`, {}), `${c} --config nope.ts`, 'a named config that is not there: unsure');
});

test('config: a workspace, a config built on another file, an unreadable or huge config: unsure, so no flag', () => {
  const c = 'npx vitest run';
  assert.equal(flag(c, { '/work/app/vitest.workspace.ts': 'export default ["a"];', '/work/app/vitest.config.ts': 'export default {};' }), c, 'workspace file');
  assert.equal(flag(`${c} --workspace ws.ts`, {}), `${c} --workspace ws.ts`);
  for (const text of [
    "import { mergeConfig } from 'vitest/config'; export default mergeConfig(base, {});",
    "import base from './vitest.base'; export default base;",
    "import base from '../vitest.base.mjs'; export default base;",
    "export default { extends: './base' };",
    "const b = await import(`./x/${n}`); export default b;",
    "export default { test: { projects: ['packages/*'] } };",
  ]) assert.equal(flag(c, { '/work/app/vitest.config.ts': text }), c, text);
  assert.equal(flag(c, { '/work/app/vitest.config.ts': `export default {}; // ${'x'.repeat(250_000)}` }), c, 'too large');
  const broken = { exists: (p) => norm(p) === '/work/app/vitest.config.ts', read: () => { throw new Error('EACCES'); } };
  assert.equal(withVitestWorkers(c, 'bash', 8, { cwd: '/work/app', env: {}, ...broken }), c, 'unreadable');
});

test('withVitestWorkers: npm exec without -- gets no flag (npm keeps it); with -- it does', () => {
  assert.equal(withVitestWorkers('npm exec vitest run', 'bash', 8), 'npm exec vitest run');
  assert.equal(withVitestWorkers('npm exec vitest run', 'bash', 'env'), 'npm exec vitest run');
  assert.equal(withVitestWorkers('npm exec -- vitest run', 'bash', 8), 'npm exec -- vitest run --maxWorkers=8');
  assert.equal(withVitestWorkers('pnpm exec vitest run', 'bash', 8), 'pnpm exec vitest run --maxWorkers=8');
});

const SHARED_INPUTS = {
  'spread of a default import from a package': "import shared from '@acme/vitest-config'; export default defineConfig({ ...shared, test: { ...shared.test, include: ['a'] } });",
  'spread of an alias import': "import shared from '@/vitest.shared'; export default { ...shared };",
  'spread of a tilde alias import': "import shared from '~/cfg'; export default { ...shared };",
  'spread of a hash alias import': "import shared from '#shared'; export default { ...shared };",
  'a re-exported default': "export { default } from '@acme/vitest-config';",
  'a star re-export': "export * from '@acme/vitest-config';",
  'module.exports = require': "module.exports = require('@acme/vitest-config');",
  'createRequire': "import { createRequire } from 'node:module'; export default createRequire(import.meta.url)('@acme/cfg');",
  'namespace import spread': "import * as shared from '@acme/vitest-config'; export default { ...shared };",
  'named import spread': "import { base } from '@acme/vitest-config'; export default { ...base };",
  'named import with a rename': "import { base as b } from '@acme/vitest-config'; export default defineConfig(b);",
  'imported binding as the config': "import shared from '@acme/vitest-config'; export default shared;",
  'imported binding as the defineConfig argument': "import shared from '@acme/vitest-config'; export default defineConfig(shared);",
  'require with destructuring': "const { base } = require('@acme/vitest-config'); module.exports = { ...base };",
  'require with a plain binding': "const shared = require('@acme/vitest-config'); module.exports = shared;",
};
for (const [name, text] of Object.entries(SHARED_INPUTS)) {
  test(`config: ${name} takes settings from elsewhere, so no flag`, () => {
    const c = 'npx vitest run';
    assert.equal(flag(c, { '/work/app/vitest.config.ts': text }), c);
  });
}

test('config: a config that only imports and calls plugins still gets the flag', () => {
  const c = 'npx vitest run';
  for (const text of [
    "import vue from '@vitejs/plugin-vue'; import tailwindcss from '@tailwindcss/vite'; import tsconfigPaths from 'vite-tsconfig-paths'; import AutoImport from 'unplugin-auto-import/vite';\nimport { defineConfig } from 'vitest/config'; import path from 'node:path';\nexport default defineConfig({ plugins: [vue(), tailwindcss(), tsconfigPaths(), AutoImport()], resolve: { alias: { '@': path.resolve('src') } }, test: { include: ['a'] } });",
    "const vue = require('@vitejs/plugin-vue'); module.exports = { plugins: [vue()] };",
  ]) assert.ok(flag(c, { '/work/app/vitest.config.ts': text }).includes(FLAGGED), text);
});

test('config: the folder the segment runs in is used, including after a leading cd', () => {
  const limit = 'export default { test: { maxWorkers: 1 } };';
  const env = { cwd: '/w', exists: () => false, read: () => '' };
  const files = { '/w/app/vitest.config.ts': limit, '/w/lib/vitest.config.ts': 'export default {};', '/w/app': '', '/w/lib': '' };
  const fs = fakeFs(files);
  const rewrite = (c) => {
    const { heavy, flags } = classifyCommand(c, env);
    return rewriteCommand(c, heavy, flags, 'LAUNCH', (cs) => cs[0], 'bash', () => 8, () => 'env', { cwd: '/w', env: {}, ...fs });
  };
  assert.doesNotMatch(rewrite('cd app && npx vitest run'), /maxWorkers/, 'app has a limit');
  assert.match(rewrite('cd lib && npx vitest run'), /maxWorkers/, 'lib has none');
  assert.match(rewrite('npx vitest run'), /maxWorkers/, '/w has none');
  assert.doesNotMatch(rewrite('cd missing && npx vitest run'), /maxWorkers/, 'a folder that is not there: unsure');
  assert.doesNotMatch(rewrite('cd app && cd ../lib && npx vitest run'), /maxWorkers/, 'two cds: unsure');
});

test('config: a project that wants the queue number reads AC_TEST_WORKERS itself, and the queue still exports it', async () => {
  const files = new Map([['/work/app/vitest.config.ts', 'export default { test: { maxWorkers: Number(process.env.AC_TEST_WORKERS) || undefined } };']]);
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { files, input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.equal(r.spawn.env.AC_TEST_WORKERS, '27');
  assert.equal(r.spawn.args.some((a) => /maxWorkers/i.test(a)), false);
});

test('run: a config with maxWorkers 1 keeps the run at what the config says; no config, the flag goes in', async () => {
  const files = new Map([['/work/app/vitest.config.ts', 'export default { test: { maxWorkers: 1 } };']]);
  const held = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { files });
  assert.equal(held.spawn.args.some((a) => /maxWorkers/i.test(a)), false);
  const free = await run(['--resource', 'box:8', '--', 'vitest', 'run']);
  assert.ok(free.spawn.args.some((a) => /^--maxWorkers=\d+$/.test(a)));
});

test('browser: --browser in any form gets no flag', () => {
  for (const c of ['vitest run --browser', 'vitest run --browser=chromium', 'vitest run --browser.enabled', 'vitest run --browser.name chromium', 'vitest run --browser.headless=false', 'vitest run --no-browser', 'npx vitest --browser.provider=playwright run']) {
    assert.equal(withVitestWorkers(c, 'bash', 8), c, c);
    assert.deepEqual(withVitestWorkersArgv(c.split(' '), 8), c.split(' '), c);
  }
});

test('minimums: --minWorkers and its kin on the command line or in the env get no flag', () => {
  for (const c of ['vitest run --minWorkers=16', 'vitest run --min-workers 16', 'vitest run --minThreads=2', 'vitest run --minForks=2', 'vitest run --maxThreads=2', 'vitest run --maxForks 2', 'vitest run --singleFork', 'vitest run --poolOptions.forks.singleFork', 'vitest run --pool=forks --poolOptions.forks.maxForks=2', 'VITEST_MIN_WORKERS=2 vitest run']) {
    assert.equal(withVitestWorkers(c, 'bash', 8), c, c);
  }
  assert.equal(flag('vitest run', {}, '/work/app', { VITEST_MIN_WORKERS: '4' }), 'vitest run', 'an inherited VITEST_MIN_WORKERS');
});

// ---- several segments on one line (the review's finding 3) ----
test('rewrite: node --test and vitest segments each get their flag, in any order and with several vitest segments', () => {
  const env = { cwd: '/w', exists: () => false, read: () => { throw new Error('ENOENT'); } };
  const body = (c) => {
    const { heavy, flags } = classifyCommand(c, env);
    const out = rewriteCommand(c, heavy, flags, 'LAUNCH', (cs) => cs[0], 'bash', () => 8, () => 'env', { cwd: '/w', env: {}, exists: () => false, read: () => '' });
    return /-- '(.*)'$/s.exec(out)[1];
  };
  const node = '--test-concurrency="${AC_RESOURCE_BOX:-8}"';
  assert.equal(body('node --test tests/ && npx vitest run'), `node --test ${node} tests/ && npx vitest run ${ENV_FLAG}`);
  assert.equal(body('npx vitest run && node --test tests/'), `npx vitest run ${ENV_FLAG} && node --test ${node} tests/`);
  assert.equal(body('npx vitest run && node --test tests/ && npx vitest run src/unit/'), `npx vitest run ${ENV_FLAG} && node --test ${node} tests/ && npx vitest run ${ENV_FLAG} src/unit/`);
  assert.equal(body('node --test tests/ && npx vitest run; node --test tests/ && vitest run'), `node --test ${node} tests/ && npx vitest run ${ENV_FLAG}; node --test ${node} tests/ && vitest run ${ENV_FLAG}`);
});

// ---- the formula's small-machine and rule edges (nits) ----
test('formula: a small machine never gets more workers than vitest would pick alone (cores - 1)', () => {
  assert.equal(testWorkers({ cores: 2, box: 8 }), 1);
  assert.equal(testWorkers({ cores: 4, box: 8 }), 3);
  assert.equal(testWorkers({ cores: 6, box: 8 }), 5);
  assert.equal(testWorkers({ cores: 8, box: 8 }), 7);
  assert.equal(testWorkers({ cores: 1, box: 8 }), 1);
});

test('rule: null, empty and non-numbers for reserve and floor mean the default', () => {
  for (const v of [null, '', false, true, 'x', undefined]) {
    assert.deepEqual(testWorkersRule({ cpu: { testWorkers: { reserve: v, floor: v } } }), { enabled: true, reserve: 4, floor: 4 }, String(v));
  }
  assert.equal(testWorkersRule({ cpu: { testWorkers: { reserve: 0 } } }).reserve, 0, 'zero is a real value');
  assert.equal(testWorkersRule({ cpu: { testWorkers: { reserve: '6' } } }).reserve, 6);
});

test('run: only a run that can start test workers is sized', async () => {
  for (const cmd of [['eslint', '.'], ['cargo', 'test'], [NODE, 'script.mjs']]) {
    const r = await run(['--resource', 'box:8', '--', ...cmd], { input: { cores: 32, busy: 1, leaseSum: 0 } });
    assert.equal(r.inputCalls.length, 0, cmd.join(' '));
    assert.equal('AC_TEST_WORKERS' in r.spawn.env, false, cmd.join(' '));
  }
  for (const cmd of [['vitest', 'run'], ['npx', 'playwright', 'test'], ['npm', 'test'], ['npm', 'run', 'e2e']]) {
    const r = await run(['--resource', 'box:8', '--', ...cmd], { input: { cores: 32, busy: 1, leaseSum: 0 } });
    assert.equal(r.inputCalls.length, 1, cmd.join(' '));
    assert.ok(r.spawn.env.AC_TEST_WORKERS, cmd.join(' '));
  }
  const byClass = await run(['--resource', 'box:8', '--class', 'vitest-full', '--', NODE, 'run-tests.mjs'], { input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.equal(byClass.inputCalls.length, 1, 'a vitest class is sized whatever the command');
});

test('run: push-gate and test-suite classes and ci scripts are sized, with the lease noted and no flag added', async () => {
  const inp = { input: { cores: 32, busy: 1, leaseSum: 0 } };
  for (const cls of ['push-gate', 'push-light', 'test-suite']) {
    const r = await run(['--resource', 'box:8', '--class', cls, '--', 'git', 'push', 'origin', 'x'], inp);
    assert.equal(r.inputCalls.length, 1, cls);
    assert.equal(r.spawn.env.AC_TEST_WORKERS, '27', cls);
    assert.deepEqual(r.noted, [27], cls);
    assert.deepEqual(r.spawn.args, ['push', 'origin', 'x'], cls);
  }
  for (const cmd of [['npm', 'run', 'ci'], ['pnpm', 'run', 'ci:full'], ['yarn', 'ci'], ['yarn', 'run', 'ci:unit'], ['bun', 'run', 'ci']]) {
    const r = await run(['--resource', 'box:8', '--', ...cmd], inp);
    assert.equal(r.inputCalls.length, 1, cmd.join(' '));
    assert.equal(r.spawn.env.AC_TEST_WORKERS, '27', cmd.join(' '));
    assert.equal(r.spawn.args.some((a) => /maxWorkers/i.test(a)), false, cmd.join(' '));
  }
});

test('run: npm ci (an install), lint, build and cargo runs, and other classes get nothing', async () => {
  for (const cmd of [['npm', 'ci'], ['pnpm', 'run', 'cipher'], ['npm', 'run', 'ci-x'], ['npm', 'run', 'lint'], ['npm', 'run', 'build'], ['npm', 'install'], ['cargo', 'build']]) {
    const r = await run(['--resource', 'box:8', '--', ...cmd], { input: { cores: 32, busy: 1, leaseSum: 0 } });
    assert.equal(r.inputCalls.length, 0, cmd.join(' '));
    assert.equal('AC_TEST_WORKERS' in r.spawn.env, false, cmd.join(' '));
  }
  const lint = await run(['--resource', 'box:8', '--class', 'lint', '--', 'git', 'push'], { input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.equal('AC_TEST_WORKERS' in lint.spawn.env, false);
});

test('run: a push-gate run notes the count on the lease, keeps the outer value when nested, and honours the off switch', async () => {
  const noted = await run(['--resource', 'box:8', '--class', 'push-gate', '--', 'git', 'push'], { input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.ok(noted.spawn.env.AC_TEST_WORKERS);
  assert.equal(noted.noted.length, 1);
  const nested = await run(['--resource', 'box:2', '--class', 'push-gate', '--', 'npm', 'run', 'ci'], {
    env: { AC_TEST_WORKERS: '9', AC_RESOURCE_LEASE: 'ab'.repeat(6) },
    held: { id: 'ab'.repeat(6), pid: 1, box: 8, resources: {}, ramMb: 0 },
    input: () => { throw new Error('must not be read'); },
  });
  assert.equal(nested.spawn.env.AC_TEST_WORKERS, '9');
  const rules = loadRules({});
  rules.cpu = { ...(rules.cpu ?? {}), testWorkers: { enabled: false } };
  const off = await run(['--resource', 'box:8', '--class', 'push-gate', '--', 'git', 'push'], { rules, input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.equal('AC_TEST_WORKERS' in off.spawn.env, false);
  assert.equal(off.inputCalls.length, 0);
});

test('gate: when the queue exports no number the env-driven flag expands to nothing; with one it is a single argument', () => {
  const text = withVitestWorkers('printf "[%s]" run', 'bash', 'env', null).replace('printf', 'printf').replace(/^/, '');
  // The same expansion in a real shell: the flag word is present only when AC_TEST_WORKERS is set and not empty.
  const probe = `printf '[%s]' a ${ENV_FLAG} b`;
  const sh = (env) => spawnSync('bash', ['-c', probe], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', windowsHide: true });
  const unset = sh({});
  if (unset.error || unset.status !== 0) return; // no bash here: the PowerShell and text forms are covered above
  assert.equal(unset.stdout, '[a][b]');
  assert.equal(sh({ AC_TEST_WORKERS: '12' }).stdout, '[a][--maxWorkers=12][b]');
  assert.equal(sh({ AC_TEST_WORKERS: '' }).stdout, '[a][b]');
  assert.equal(text, 'printf "[%s]" run');
});

// ---- the granted count on the lease (finding 5) ----
test('inputs: a lease not yet warm counts the workers it was granted; a warm one and an old lease without the field do not', () => {
  const sum = (h) => testWorkersInputs({ dir: '/l', machine: { cores: 32 }, resources: [{ name: 'box', holders: [h] }] }, { ownId: 'me', readFile: () => { throw new Error('x'); } }).leaseSum;
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: null, expected: null, testWorkers: 28 }), 28, 'just started, granted 28');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: { cpu: 4, fresh: true, warm: false }, expected: null, testWorkers: 28 }), 28, 'sampling but not warm');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: { cpu: 25, fresh: true, warm: true }, expected: null, testWorkers: 28 }), 25, 'warm: the measure decides');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: null, expected: null }), 8, 'an older lease without the field');
  assert.equal(sum({ id: 'a', units: 8, charged: 8, measured: null, expected: null, testWorkers: null }), 8);
});

test('run: the granted count is written onto the lease before the command starts', async () => {
  const r = await run(['--resource', 'box:8', '--', 'vitest', 'run'], { input: { cores: 32, busy: 1, leaseSum: 0 } });
  assert.deepEqual(r.noted, [27]);
  const nested = await run(['--resource', 'box:2', '--', 'vitest', 'run'], {
    env: { AC_TEST_WORKERS: '9', AC_RESOURCE_LEASE: 'ab'.repeat(6) }, held: { id: 'ab'.repeat(6), pid: 1, box: 8, resources: {}, ramMb: 0 },
  });
  assert.deepEqual(nested.noted, [], 'a nested run records nothing');
});

test('ledger: two runs granted together: the second counts the first at its granted workers, and the field leaves with the lease', async () => {
  const w = makeWorld({ live: true, rules: { ...baseRules(), rules: [] } });
  try {
    const a = await w.acq({ box: 8, label: 'first', cls: 'vitest-full', pid: 9001 });
    const holder = () => resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').holders.find((h) => h.label === 'first');
    assert.equal(holder().testWorkers, null, 'nothing recorded yet');
    a.noteTestWorkers(28);
    assert.equal(holder().testWorkers, 28);
    const second = testWorkersInputs(resourceStatus({ ...w.opts }), { ownId: 'someone-else', readFile: () => { throw new Error('x'); } });
    assert.equal(second.leaseSum, 28, 'counted at its granted size, not the declared 8');
    assert.equal(testWorkers({ ...second, cores: 32, box: 8 }), 8, 'so the second run does not pile 20 more on 28');
    assert.ok(existsSync(join(w.dir, `lease-${a.id}.tw`)));
    a.release();
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.tw`)), false);
    a.noteTestWorkers(5);
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.tw`)), false, 'a released lease records nothing');
  } finally { w.done(); }
});
