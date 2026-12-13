// Resource gate: the classifier (every must-match and must-not-match example from
// the 2026-10-17 heavy-command research), the rewrite, the four settings modes and
// the hook (composition with the bash-tail rewrite, run for real in bash).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT, queueFreeEnv } from './helpers.mjs';
import {
  classifyCommand, scanCommand, wordsOf, rewriteCommand, wrapSegment, wrapLosesCwd, withTestConcurrency, gateDecision, bannedCommand, gateMode, gateDisabledByEnv, DEFAULT_GATE_MODE, rewriteNote, declaredPushClass, REWRITE_NOTE_MAX,
} from '../hooks/lib/resource-gate.mjs';
import { hooksConfig } from './lib/registrations.mjs';

// A pretend file system: a set of existing paths and a map of file contents.
function fakeFs(files = {}, dirs = []) {
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
  const have = new Set([...Object.keys(files).map(norm), ...dirs.map(norm)]);
  return { exists: (p) => have.has(norm(p)), read: (p) => { const v = files[Object.keys(files).find((k) => norm(k) === norm(p))]; if (v === undefined) throw new Error('ENOENT'); return v; } };
}
const NOFS = fakeFs();
const WORKERS_FLAG = '${AC_TEST_WORKERS:+--maxWorkers="$AC_TEST_WORKERS"}'; // the gate's env-driven vitest flag (empty when the queue exports no number)
const CWD = '/work/app';
const classes = (command, fs = NOFS, cwd = CWD) => classifyCommand(command, { cwd, ...fs }).heavy.map((h) => h.class);
const heavy = (c, fs, cwd) => classes(c, fs, cwd).length > 0;

// --- must match ---------------------------------------------------------------

test('classify: E2E full, affected, targeted (the spec path still boots the pool)', () => {
  assert.deepEqual(classes('npm run test:e2e'), ['e2e']);
  assert.deepEqual(classes('npm run test:e2e:affected'), ['e2e']);
  assert.deepEqual(classes('npm run test:e2e:who'), ['e2e']); // widened: any e2e variant script is queued, only the non-test ones are exempt
  assert.deepEqual(classes('pnpm test:e2e'), ['e2e']);
  assert.deepEqual(classes('npm run test:e2e -- install-*.spec.ts'), ['e2e-spec']);
  assert.deepEqual(classes('npx playwright test e2e/game.spec.ts'), ['e2e-spec']);
  assert.deepEqual(classes('cd e2e && npx playwright test'), ['e2e']);
  assert.deepEqual(classes('node scripts/run-test-e2e.mjs'), ['e2e']);
  assert.deepEqual(classes('node scripts/run-affected-e2e.mjs'), ['e2e']);
});

test('classify: E2E must-not-match list', () => {
  for (const c of [
    'npm run test:e2e:install', 'npx playwright install chromium', 'npx playwright --version', 'grep -rn test:e2e package.json',
    'echo "npm run test:e2e"', 'cat scripts/run-test-e2e.mjs', 'npx playwright test --list', 'npm run test:e2e -- --help',
  ]) assert.equal(heavy(c), false, c);
});

test('classify: vitest FULL is heavy, a targeted run is not (the key false positive)', () => {
  for (const c of ['npx vitest run', 'vitest', 'npx vitest run --coverage', 'npm test', 'npm test -- --reporter=dot', 'cd x && npx vitest run --reporter=verbose',
    'pnpm vitest run', 'yarn vitest', 'npm exec -- vitest run', 'pnpm exec vitest run --reporter dot']) {
    assert.deepEqual(classes(c), ['vitest-full'], c);
  }
  for (const c of [
    'vitest run path/x.test.ts', 'npx vitest run src/a.spec.ts src/b.spec.ts', 'vitest run -t "name"', 'vitest related src/a.ts', 'vitest run --changed',
    'vitest --version', 'vitest --watch', 'grep vitest package.json', 'npm install -D vitest', 'npm ls vitest', 'npx vitest run foo', 'npx vitest run --shard=1/3',
    'npm test -- path/x.test.ts',
  ]) assert.equal(heavy(c), false, c);
});

test('classify: a DIRECTORY positional is medium (vitest-dir), still heavier than a file', () => {
  assert.deepEqual(classes('npx vitest run scripts/__tests__'), ['vitest-dir']);
  assert.deepEqual(classes('npx vitest run src/components/'), ['vitest-dir']);
});

test('classify: npm test follows package.json scripts.test', () => {
  const pkg = (test) => fakeFs({ '/work/app/package.json': JSON.stringify({ scripts: { test } }) });
  assert.deepEqual(classes('npm test', pkg('vitest run')), ['vitest-full']);
  assert.deepEqual(classes('npm test', pkg('vitest run src/a.test.ts')), []);
  assert.deepEqual(classes('npm test -- src/a.test.ts', pkg('vitest run')), []);
  assert.deepEqual(classes('npm test', pkg('node --test')), ['node-test-full']);
  assert.deepEqual(classes('npm test', pkg('jest')), ['vitest-full'], 'a known runner we do not name is a full run');
  assert.deepEqual(classes('npm test', pkg('echo ok')), []);
  assert.deepEqual(classes('npm test', fakeFs({ '/work/app/package.json': '{}' })), [], 'a package without a test script');
  assert.deepEqual(classes('npm test', fakeFs({ '/work/package.json': JSON.stringify({ scripts: { test: 'vitest' } }) })), ['vitest-full'], 'package.json is found above the cwd');
});

test('classify: pre-push gate only where a heavy pre-push hook exists', () => {
  const hooked = fakeFs({ '/work/app/.husky/pre-push': '#!/bin/sh', '/work/app/.git': '' });
  assert.deepEqual(classes('git push origin HEAD:main', hooked), ['push-gate']);
  assert.deepEqual(classes('git push -u origin feat/x', hooked), ['push-gate']);
  assert.deepEqual(classes('git -c core.hooksPath=.githooks push', fakeFs({ '/work/app/.githooks/pre-push': 'x', '/work/app/.git': '' })), ['push-gate']);
  assert.deepEqual(classes('git push', fakeFs({ '/work/app/.git': '' })), [], 'no pre-push hook');
  for (const c of ['git push --delete origin x', 'git push --dry-run', 'git push -n', 'git push --tags origin', 'git log --grep push', 'echo git push']) {
    assert.equal(heavy(c, hooked), false, c);
  }
});

test('classify: agent-templates pushes and ci-local pass through (they hold their own lease)', () => {
  const at = fakeFs({ '/work/app/.githooks/pre-push': 'x', '/work/app/scripts/ci-local.mjs': 'x', '/work/app/.git': '' });
  const r = classifyCommand('git -c core.hooksPath=.githooks push', { cwd: CWD, ...at });
  assert.deepEqual(r.heavy, []);
  assert.deepEqual(r.passed, ['ci-local']);
  assert.deepEqual(classifyCommand('node scripts/ci-local.mjs', { cwd: CWD, ...NOFS }).passed, ['ci-local']);
  assert.deepEqual(classifyCommand('node scripts/ci-local.mjs --full', { cwd: CWD, ...NOFS }).heavy, []);
});

test('classify: node --test, lint, emulator, gradle, firebase emulators, installs', () => {
  assert.deepEqual(classes('node --test'), ['node-test-full']);
  assert.deepEqual(classes('node --test --test-concurrency=8 plugins/agent-companion/tests/'), ['node-test-full']);
  assert.equal(heavy('node --test scripts/tests/foo.test.mjs'), false);
  assert.equal(heavy('node --check x.mjs'), false);

  assert.deepEqual(classes('npx eslint .'), ['lint']);
  assert.deepEqual(classes('tsc --noEmit'), ['lint']);
  assert.deepEqual(classes('npx vue-tsc --noEmit'), ['lint']);
  assert.deepEqual(classes('npm run lint'), ['lint']);
  assert.deepEqual(classes('pnpm typecheck'), ['lint']);
  assert.deepEqual(classes('biome check .'), ['lint']);
  for (const c of ['eslint src/a.ts', 'npx eslint src/a.ts src/b.vue', 'tsc --version', 'tsc --help']) assert.equal(heavy(c), false, c);

  assert.deepEqual(classes('emulator -avd app-native-check -no-window'), ['emulator']);
  assert.deepEqual(classes('emulator @Pixel_7'), ['emulator']);
  for (const c of ['emulator -list-avds', 'adb devices', 'adb emulators', 'echo emulator']) assert.equal(heavy(c), false, c);

  assert.deepEqual(classes('./gradlew assembleDebug'), ['gradle']);
  assert.deepEqual(classes('gradlew.bat bundleRelease'), ['gradle']);
  assert.deepEqual(classes('npm run build:apk:dev'), ['gradle']);
  assert.deepEqual(classes('npx cap sync android'), ['gradle']);
  for (const c of ['./gradlew --stop', './gradlew --version', 'gradle tasks']) assert.equal(heavy(c), false, c);

  assert.deepEqual(classes('npx firebase emulators:start'), ['fs-emulator']);
  assert.deepEqual(classes('firebase emulators:exec "npm test"'), ['fs-emulator']);
  for (const c of ['firebase deploy', 'firebase emulators:export out']) assert.equal(heavy(c), false, c);

  assert.deepEqual(classes('npm ci'), ['install']);
  assert.deepEqual(classes('npm ci --prefer-offline'), ['install']);
  assert.deepEqual(classes('npm install'), ['install']);
  assert.deepEqual(classes('pnpm install --frozen-lockfile'), ['install']);
  assert.deepEqual(classes('yarn'), ['install']);
  for (const c of ['npm install -g foo', 'npm install lodash', 'npm ls', 'npm view x version', 'npm config get registry', 'yarn add foo']) assert.equal(heavy(c), false, c);
});

// --- structure: segments, quotes, shells, prefixes ---------------------------------

test('classify: text inside quotes and heredoc bodies is not a command', () => {
  for (const c of [
    'echo "npm ci"', "echo 'npx vitest run'", 'grep -r "vitest run" src', 'git commit -m "run vitest and npm ci"',
    'printf "%s\\n" "npm run test:e2e"', "cat <<'EOF'\nnpm test\nnpx vitest run\nEOF", 'cat <<EOF > notes.txt\nnpm ci\nEOF\nls',
  ]) assert.equal(heavy(c), false, c);
  // ...but the command after the heredoc is
  assert.deepEqual(classes(['cat <<EOF', 'npm ci', 'EOF', 'npx vitest run'].join('\n')), ['vitest-full']);
});

test('classify: each shell segment is classified on its own', () => {
  assert.deepEqual(classes('cd app && npx vitest run && npm run lint'), ['vitest-full', 'lint']);
  assert.deepEqual(classes('echo start; npm ci; echo done'), ['install']);
  assert.deepEqual(classes('npx vitest run | tail -5'), ['vitest-full']);
  assert.deepEqual(classes('npx vitest run 2>&1 | tee out.txt'), ['vitest-full']);
  assert.deepEqual(classes('npx vitest run > out.txt 2>&1'), ['vitest-full']);
  assert.deepEqual(classes('npm test &'), ['vitest-full']);
  assert.deepEqual(classes('FOO=1 BAR="a b" npx vitest run'), ['vitest-full']);
  assert.deepEqual(classes('time nohup npx vitest run'), ['vitest-full']);
  assert.deepEqual(classes('env CI=1 npm run test:e2e'), ['e2e']);
  assert.deepEqual(classes('cross-env NODE_ENV=test npx vitest run'), ['vitest-full']);
  assert.deepEqual(classes('timeout 600 npm ci'), ['install']);
});

test('classify: looks inside bash -c, sh -c, cmd /c and powershell -Command', () => {
  assert.deepEqual(classes('bash -c "cd x && npx vitest run"'), ['vitest-full']);
  assert.deepEqual(classes("bash -lc 'npm ci'"), ['install']);
  assert.deepEqual(classes('sh -c "npm run test:e2e"'), ['e2e']);
  assert.deepEqual(classes('cmd //c "npm ci"'), ['install']);
  assert.deepEqual(classes('cmd /c start /b npm ci'), ['install']);
  assert.deepEqual(classes('powershell -Command "npm run test:e2e"'), ['e2e']);
  assert.equal(heavy('bash -c "echo hi"'), false);
  assert.equal(heavy('bash script.sh'), false);
});

test('classify: a command already in the queue passes through, inner command unexamined', () => {
  const q = "node 'C:/Users/me/.claude/agent-companion/bin/resource-queue.mjs' run --class vitest-full --label vitest-full -- 'npx vitest run'";
  const r = classifyCommand(q, { cwd: CWD, ...NOFS });
  assert.deepEqual(r.heavy, []);
  assert.deepEqual(r.passed, ['wrapped']);
  for (const c of [
    'node scripts/resource-queue.mjs run --resource box:8 -- npm test',
    'node plugins/agent-companion/scripts/ci-budget.mjs run --resource box:4 -- npx vitest run',
  ]) assert.deepEqual(classifyCommand(c, { cwd: CWD, ...NOFS }).heavy, [], c);
  // a different command after a wrapped one is still examined
  assert.deepEqual(classes(`${q} && npm ci`), ['install']);
});

test('classify: RESOURCE_QUEUE=0 in front of a segment skips that segment only', () => {
  assert.equal(heavy('RESOURCE_QUEUE=0 npm test'), false);
  assert.equal(heavy('env RESOURCE_QUEUE=0 npx vitest run'), false);
  assert.deepEqual(classes('RESOURCE_QUEUE=0 npm test && npm ci'), ['install']);
});

test('scanCommand: offsets, quotes, comments, substitution and groups', () => {
  const c = 'cd "a && b" && npm ci # not && this';
  const { segments } = scanCommand(c);
  assert.deepEqual(segments.map((s) => s.text.trim()), ['cd "a && b"', 'npm ci']);
  assert.equal(c.slice(segments[1].start, segments[1].end).trim(), 'npm ci');
  assert.deepEqual(scanCommand('echo $(npm ci; ls) && ls').segments.map((s) => s.text.trim()), ['echo $(npm ci; ls)', 'ls']);
  assert.ok(scanCommand('(cd x && npm ci)').flags.has('group'));
  assert.ok(scanCommand('cat <<EOF\nx\nEOF').flags.has('heredoc'));
  assert.deepEqual(wordsOf(`npx vitest run 'a b' "c d" > out 2>&1`), ['npx', 'vitest', 'run', 'a b', 'c d']);
});

// --- rewriting ------------------------------------------------------------------

const LAUNCHER = 'C:/Users/me/.claude/agent-companion/bin/resource-queue.mjs';
const rewrite = (command, fs = NOFS) => {
  const f = classifyCommand(command, { cwd: CWD, ...fs });
  return rewriteCommand(command, f.heavy, f.flags, LAUNCHER, (cs) => cs[0]);
};

test('rewrite: the whole line is wrapped unchanged; only a leading cd stays outside', () => {
  assert.equal(rewrite('cd app && npx vitest run'), `cd app && ${wrapSegment('npx vitest run', 'vitest-full', LAUNCHER)}`);
  assert.equal(rewrite('npx vitest run | tail -5'), wrapSegment('npx vitest run | tail -5', 'vitest-full', LAUNCHER));
  assert.equal(rewrite('npm ci && npx vitest run'), wrapSegment('npm ci && npx vitest run', 'install', LAUNCHER), 'one wrap, the first heavy class (the caller picks the heaviest)');
  assert.equal(rewrite('npm test &'), wrapSegment('npm test &', 'vitest-full', LAUNCHER));
  assert.equal(rewrite('M=1; npm ci'), wrapSegment('M=1; npm ci', 'install', LAUNCHER), 'an assignment before the heavy segment goes in with it');
  assert.equal(rewrite('cd $D && npm ci'), wrapSegment('cd $D && npm ci', 'install', LAUNCHER), 'a cd with an expansion is not hoisted');
  assert.equal(rewrite('echo hi'), 'echo hi');
});

test('rewrite: a leading cd with ;, a newline, quotes, spaces, drive paths or -- stays outside, byte for byte', async () => {
  const w = wrapSegment('npm ci', 'install', LAUNCHER);
  for (const head of ['cd app && ', 'cd app; ', 'cd app ;', 'cd app\n', 'cd -- app && ', 'cd -- app; ', 'cd "my dir/x y" && ', "cd 'my dir' ; ",
    'cd C:/work/wt && ', 'cd /c/work/wt; ', 'cd -- "C:/a b" && ', 'cd C:\\work\\wt && ']) {
    assert.equal(rewrite(`${head}npm ci`), `${head}${w}`, JSON.stringify(head));
    const d = await dec(`${head}npm ci`, { mode: 'rewrite' });
    assert.equal(d.action, 'rewrite', JSON.stringify(head));
  }
  assert.equal(rewrite('cd app; npm ci | tail -3'), `cd app; ${wrapSegment('npm ci | tail -3', 'install', LAUNCHER)}`);
});

test('rewrite: a cd the gate cannot verify keeps the denial', async () => {
  for (const c of ['cd a && cd b && npm ci', 'cd a; cd b; npm ci', 'cd -P a && npm ci', 'cd a b && npm ci', 'cd -- a b; npm ci', '(cd a; npm ci)',
    'cd $D; npm ci', 'cd a && npm ci && cd ..', 'npm ci; cd a', 'cd a && pushd b && npm ci']) {
    const d = await dec(c, { mode: 'rewrite' });
    assert.equal(d.action, 'deny', c);
  }
});

test('rewrite: a leading cd then one ( ... ) group is hoisted; the group is wrapped whole', async () => {
  for (const [head, group] of [
    ['cd app && ', '( npm ci; npm run lint )'], ['cd app; ', '(npm ci 2>&1 | tail -5)'], ['cd app\n', '( npm ci )'],
    ['cd -- app && ', '(npm ci --no-audit)'], ['cd app && ', '(npm ci 2>&1 | tail -5) && git diff --stat'], ['cd app && ', '(npm ci > out.log 2>&1; echo done >> out.log) ; tail -3 out.log'],
  ]) {
    const c = `${head}${group}`;
    assert.equal(rewrite(c), `${head}${wrapSegment(group, 'install', LAUNCHER)}`, JSON.stringify(c));
    const d = await dec(c, { mode: 'rewrite' });
    assert.equal(d.action, 'rewrite', JSON.stringify(c));
    assert.equal(wrapLosesCwd(c), false, JSON.stringify(c));
  }
});

test('rewrite: a group the gate cannot verify keeps the denial', async () => {
  for (const c of ['cd a && cd b && ( npm ci )', 'cd a && ( cd b; npm ci )', 'cd a && ( npm ci; cd .. )', 'cd -P a && ( npm ci )', 'cd a b && ( npm ci )',
    'cd $D && ( npm ci )', 'cd a && ( ( npm ci ) )', 'cd a && ( npm ci ) && ( npm test )', 'cd a && ( npm ci ) || echo failed', 'cd a && ( npm ci ) &',
    'cd a && ( npm ci; pushd b ) && echo x', 'cd a && { npm ci; }', 'cd a && ( npm ci ) && cd ..', 'npm ci && cd a && ( npm ci )']) {
    const d = await dec(c, { mode: 'rewrite' });
    assert.equal(d.action, 'deny', c);
  }
});

test('rewrite: wrapLosesCwd flags a directory change inside the wrapped part only', () => {
  assert.equal(wrapLosesCwd('cd app && npm ci'), false);
  assert.equal(wrapLosesCwd('npm ci && cd app'), true);
  assert.equal(wrapLosesCwd('cd a && npm ci; pushd b'), true);
  assert.equal(wrapLosesCwd('npm ci'), false);
});

test('decision: rewrite mode denies, with the reason, a line whose directory change would not last', async () => {
  const d = await dec('npm ci && cd sub', { mode: 'rewrite' });
  assert.equal(d.action, 'deny');
  assert.match(d.text, /changes directory/);
  assert.equal((await dec('cd sub && npm ci', { mode: 'rewrite' })).action, 'rewrite');
});

test('classify: a push with --no-verify skips the pre-push hook, so it is not heavy', () => {
  const fs = fakeFs({ '/work/app/.git/hooks/pre-push': '#!/bin/sh\nnpm test\n' }, ['/work/app/.git']);
  assert.equal(heavy('git push origin main', fs), true);
  assert.equal(heavy('git push -q --no-verify origin main', fs), false);
});

test('rewrite: a heredoc or a group is wrapped as one whole command', () => {
  const c = '(cd x && npm ci)';
  assert.equal(rewrite(c), wrapSegment(c, 'install', LAUNCHER));
});

const HAVE_BASH = spawnSync('bash', ['-c', 'exit 0'], { windowsHide: true }).status === 0;
// The gate runs the suites without node's directory on PATH; the real-bash tests below need `node` there.
const NODE_PATH = `${dirname(process.execPath).split('\\').join('/')}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH}`;
const BASH = (() => {
  const gb = 'C:\\Program Files\\Git\\bin\\bash.exe';
  return process.platform === 'win32' && existsSync(gb) ? gb : 'bash';
})();

test('rewrite: quotes, spaces and metacharacters survive as exactly one argument', { skip: !HAVE_BASH && 'bash unavailable' }, () => {
  const fx = makeFixture();
  try {
    // A stand-in launcher that prints the argv it received as JSON.
    const stub = join(fx.dir, 'stub-queue.mjs');
    writeFileSync(stub, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    for (const cmd of [`FOO='a b' npx vitest run --reporter="dot"`, `FOO="it's" npx vitest run`, 'npx eslint "src/**/*.ts" .']) {
      const f = classifyCommand(cmd, { cwd: CWD, ...NOFS });
      assert.ok(f.heavy.length, cmd);
      const out = rewriteCommand(cmd, f.heavy, f.flags, stub.replace(/\\/g, '/'), (cs) => cs[0]);
      const r = spawnSync(BASH, ['-c', out], { encoding: 'utf8', windowsHide: true, env: { ...queueFreeEnv(), PATH: NODE_PATH } });
      assert.equal(r.status, 0, r.stderr);
      const argv = JSON.parse(r.stdout.trim());
      assert.deepEqual(argv.slice(0, 7), ['run', '--class', f.heavy[0].class, '--label', f.heavy[0].class, '--shell', 'bash']);
      assert.equal(argv[7], '--');
      assert.equal(argv[8].replace(/^\n/, ''), cmd, 'the command line arrives byte for byte as one argument (after a guard newline)');
    }
  } finally { fx.cleanup(); }
});

// --- the setting and the decision --------------------------------------------------

test('setting: names, default deny, unknown values fall back to the default', () => {
  assert.equal(DEFAULT_GATE_MODE, 'deny');
  for (const m of ['rewrite', 'deny', 'hint', 'off']) assert.equal(gateMode(m), m);
  assert.equal(gateMode('REWRITE'), 'rewrite');
  assert.equal(gateMode(undefined), 'deny');
  assert.equal(gateMode('nonsense'), 'deny');
  const pj = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  assert.equal(pj.resource_gate.default, 'deny');
  assert.equal(pj.resource_gate_permission_modes.default, 'bypassPermissions');
  assert.equal(pj.shared_resources_line.default, true);
});

test('env: RESOURCE_QUEUE=0 and a live lease token switch the gate off', () => {
  assert.equal(gateDisabledByEnv({ RESOURCE_QUEUE: '0' }), true);
  assert.equal(gateDisabledByEnv({ AC_RESOURCE_LEASE: 'abc' }), true);
  assert.equal(gateDisabledByEnv({ RESOURCE_QUEUE: '1' }), false);
  assert.equal(gateDisabledByEnv({}), false);
});

test('cloud: CLAUDE_CODE_REMOTE=true switches the gate off; any other value leaves it on', () => {
  assert.equal(gateDisabledByEnv({ CLAUDE_CODE_REMOTE: 'true' }), true);
  for (const v of ['', '0', 'false', '1', 'yes', 'TRUE', ' true ']) assert.equal(gateDisabledByEnv({ CLAUDE_CODE_REMOTE: v }), false, v);
  assert.equal(gateDisabledByEnv({ CLAUDE_CODE_REMOTE_SESSION_ID: 'x' }), false, 'the session id alone is not the cloud flag');
});

const dec = (command, opts = {}) => gateDecision(command, { cwd: CWD, env: { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' }, ...NOFS, ...opts });

test('decision: deny names the exact wrapped command and suggests run_in_background for a full suite', async () => {
  const d = await dec('cd app && npx vitest run', { mode: 'deny', ...fakeFs({}, ['/work/app/app']) });
  assert.equal(d.action, 'deny');
  assert.deepEqual(d.classes, ['vitest-full']);
  // The folder exists and has no vitest config: the flag reads the number the queue exports (empty: no flag).
  assert.match(d.text, /^cd app && node '.*resource-queue\.mjs' run --class vitest-full --label vitest-full --shell bash -- 'npx vitest run \$\{AC_TEST_WORKERS:\+--maxWorkers="\$AC_TEST_WORKERS"\}'$/m, 'the exact command is on a line of its own');
  const unknown = await dec('cd app && npx vitest run', { mode: 'deny' });
  assert.match(unknown.text, /^cd app && node '.*resource-queue\.mjs' run --class vitest-full --label vitest-full --shell bash -- 'npx vitest run'$/m, 'a folder that cannot be checked gets no flag');
  assert.match(d.text, /run_in_background: true/);
  assert.match(d.text, /10-minute foreground limit/);
  const lint = await dec('npx eslint .', { mode: 'deny' });
  assert.equal(lint.action, 'deny');
  assert.doesNotMatch(lint.text, /run_in_background/, 'a quick class does not get the background advice');
});

test('decision: rewrite returns the wrapped command; hint returns text and no command change; off and not-heavy do nothing', async () => {
  const rw = await dec('npm ci', { mode: 'rewrite' });
  assert.equal(rw.action, 'rewrite');
  assert.match(rw.command, /^node '.*resource-queue\.mjs' run --class install --label install --shell bash -- 'npm ci'$/);
  const h = await dec('npm ci', { mode: 'hint' });
  assert.equal(h.action, 'hint');
  assert.match(h.text, /resource-queue\.mjs/);
  assert.equal((await dec('npm ci', { mode: 'off' })).action, 'none');
  assert.equal((await dec('ls -la', { mode: 'deny' })).action, 'none');
  assert.equal((await dec('npx vitest run src/a.test.ts', { mode: 'deny' })).action, 'none');
  assert.equal((await dec('npm ci', { mode: 'deny', env: { RESOURCE_QUEUE: '0' } })).action, 'none');
  assert.equal((await dec('npm ci', { mode: 'deny', env: { AC_RESOURCE_LEASE: 'x' } })).action, 'none');
});

// 0.36.1: workers ran `node --test plugins/agent-companion/tests/*.test.mjs` unqueued. The glob ends in .test.mjs, so the old
// "any positional is a test file" rule took it for one targeted file. A glob, a directory or a long file list is a suite.
test('classify: node --test over a glob, a directory or many files is a full run; a few named files stay targeted', () => {
  for (const c of [
    'node --test plugins/agent-companion/tests/*.test.mjs',
    'node --test --test-concurrency=4 plugins/agent-companion/tests/*.test.mjs',
    'node --test "plugins/agent-companion/tests/*.test.mjs"',
    "node --test 'tests/**/*.test.mjs'",
    'node --test tests/{a,b}.test.mjs',
    'cd plugins/agent-companion && node --test tests/*.test.mjs',
    'node --test tests/a.test.mjs tests/',
    'node --test $(ls tests/*.test.mjs)',
    `node --test ${Array.from({ length: 8 }, (_, i) => `tests/f${i}.test.mjs`).join(' ')}`,
  ]) assert.deepEqual(classes(c), ['node-test-full'], c);
  for (const c of [
    'node --test tests/a.test.mjs',
    'node --test --test-name-pattern=foo tests/a.test.mjs',
    'node --test --test-concurrency=4 tests/a.test.mjs tests/b.test.mjs tests/c.test.mjs',
    `node --test ${Array.from({ length: 7 }, (_, i) => `tests/f${i}.test.mjs`).join(' ')}`,
  ]) assert.equal(heavy(c), false, c);
});

test('decision: a globbed node --test is rewritten into the queue; an already-queued one passes untouched, once', async () => {
  const cmd = 'node --test plugins/agent-companion/tests/*.test.mjs';
  const rw = await dec(cmd, { mode: 'rewrite' });
  assert.equal(rw.action, 'rewrite');
  assert.deepEqual(rw.classes, ['node-test-full']);
  assert.match(rw.command, /resource-queue.mjs' run --class node-test-full /);
  // The rewritten command is the queued form: feeding it back must not queue it again.
  const again = await dec(rw.command, { mode: 'rewrite' });
  assert.equal(again.action, 'none');
  assert.equal(again.queued, true);
  const manual = 'node ~/.claude/agent-companion/bin/resource-queue.mjs run --resource box:4 --label "tests" -- node --test --test-concurrency=4 plugins/agent-companion/tests/*.test.mjs';
  const m = await dec(manual, { mode: 'rewrite' });
  assert.equal(m.action, 'none');
  assert.equal(m.queued, true);
  assert.equal((await dec(cmd, { mode: 'deny' })).action, 'deny');
});

test('decision: the rewrite note is at most 160 characters, for one class or several', async () => {
  const rw = await dec('node --test plugins/agent-companion/tests/*.test.mjs', { mode: 'rewrite' });
  assert.ok(rw.text.length <= 160, `${rw.text.length}: ${rw.text}`);
  assert.ok(rw.text.startsWith('Heavy command ('));
  const many = await dec('npm run test:e2e && npx vitest run && node --test tests/ && npm ci', { mode: 'rewrite' });
  assert.ok(many.text.length <= 160, `${many.text.length}: ${many.text}`);
  assert.ok(rewriteNote('x'.repeat(400), ['y'.repeat(400)]).length <= 160);
});

test('decision: in a cloud session a heavy command passes untouched in every mode; locally it is still gated', async () => {
  const cloud = { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home', CLAUDE_CODE_REMOTE: 'true' };
  for (const mode of ['deny', 'rewrite', 'hint']) {
    for (const c of ['npm ci', 'npx vitest run', 'cd app && npm ci && node scripts/digest.mjs']) {
      assert.deepEqual(await dec(c, { mode, env: cloud }), { action: 'none', classes: [] }, `${mode}: ${c}`);
    }
  }
  const local = { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home', CLAUDE_CODE_REMOTE: 'false' };
  assert.equal((await dec('npm ci', { mode: 'deny', env: local })).action, 'deny');
  assert.equal((await dec('npm ci', { mode: 'deny', env: { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' } })).action, 'deny');
});

test('decision: rewrite that is not allowed (mode or permission rule) becomes a deny with the same command', async () => {
  const d = await dec('npm ci', { mode: 'rewrite', rewriteAllowed: false });
  assert.equal(d.action, 'deny');
  assert.match(d.text, /not run \(rewrite does not apply/);
  assert.match(d.text, /resource-queue\.mjs/);
});

test('decision: a class the user turned off (box 0) is not heavy', async () => {
  const rules = { classes: [{ id: 'install', box: 0 }, { id: 'lint', box: 3 }], claudeHome: '/nonexistent-home' };
  assert.equal((await dec('npm ci', { mode: 'deny', rulesInline: rules })).action, 'none');
  assert.equal((await dec('npx eslint .', { mode: 'deny', rulesInline: rules })).action, 'deny');
});

test('decision: fails open on garbage', async () => {
  for (const c of [undefined, null, '', '   ', 5, '"unterminated', 'a && && b', '((((']) {
    const d = await gateDecision(c, { cwd: CWD, mode: 'deny' });
    assert.ok(['none', 'deny'].includes(d.action));
  }
});

// --- the hook -----------------------------------------------------------------

const pl = (command, extra = {}, input = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-gate', tool_name: 'Bash',
  tool_input: { command, ...input }, permission_mode: 'bypassPermissions', ...extra,
});
const env = (fx, extra = {}) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out'), CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'deny', ...extra });
const gateRows = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl'));

test('hook: default setting is deny and the reason carries the wrapped command', () => {
  const fx = makeFixture();
  try {
    // no setting passed: the shipped default applies (the test helper's off is overridden to unset)
    const r = runHook('hooks/bash-tail.mjs', pl('npx vitest run'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: '' }) });
    assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /resource-queue\.mjs' run --class vitest-full/);
    assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
    const rows = gateRows(fx);
    assert.equal(rows[0].event, 'denied');
    assert.deepEqual(rows[0].classes, ['vitest-full']);
    assert.ok(!JSON.stringify(rows).includes('npx vitest'), 'the command text is never logged');
  } finally { fx.cleanup(); }
});

test('hook: deny also works for a subagent and ignores the permission mode', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', pl('npm ci', { agent_id: 'agent-9', permission_mode: 'default' }), { env: env(fx) });
    assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
  } finally { fx.cleanup(); }
});

test('hook: rewrite copies timeout, run_in_background and description unchanged and sets no permissionDecision', () => {
  const fx = makeFixture();
  try {
    const input = { description: 'install deps', timeout: 123000, run_in_background: true };
    const r = runHook('hooks/bash-tail.mjs', pl('npm ci', {}, input), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' }) });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.equal(out.updatedInput.description, 'install deps');
    assert.equal(out.updatedInput.timeout, 123000);
    assert.equal(out.updatedInput.run_in_background, true);
    assert.match(out.updatedInput.command, /^node '.*resource-queue\.mjs' run --class install --label install --shell bash -- 'npm ci'$/);
    assert.equal(gateRows(fx)[0].event, 'rewritten');
  } finally { fx.cleanup(); }
});

test('hook: rewrite outside the allowed permission modes denies; "any" lifts the limit', () => {
  const fx = makeFixture();
  try {
    const e = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' });
    const d = runHook('hooks/bash-tail.mjs', pl('npm ci', { permission_mode: 'default' }), { env: e });
    assert.equal(d.json.hookSpecificOutput.permissionDecision, 'deny');
    const any = runHook('hooks/bash-tail.mjs', pl('npm ci', { permission_mode: 'default' }), { env: { ...e, CLAUDE_PLUGIN_OPTION_RESOURCE_GATE_PERMISSION_MODES: 'any' } });
    assert.ok(any.json.hookSpecificOutput.updatedInput.command.includes('resource-queue.mjs'));
  } finally { fx.cleanup(); }
});

test('hook: a deny rule that could match the original blocks the rewrite (it must not step around Bash(npm ci:*))', () => {
  const fx = makeFixture();
  try {
    const proj = join(fx.dir, 'proj');
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(npm ci:*)'] } }));
    const r = runHook('hooks/bash-tail.mjs', pl('npm ci', { cwd: proj }), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' }) });
    assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /rewrite does not apply/);
  } finally { fx.cleanup(); }
});

test('hook: hint adds context and changes nothing; off prints nothing', () => {
  const fx = makeFixture();
  try {
    const h = runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'hint', CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' }) });
    const out = h.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.equal(out.updatedInput, undefined);
    assert.match(out.additionalContext, /resource-queue\.mjs/);
    const off = runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off', CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' }) });
    assert.equal(off.json, null);
  } finally { fx.cleanup(); }
});

test('hook: in a cloud session (CLAUDE_CODE_REMOTE=true) a heavy install passes through in deny, rewrite and hint; locally it is still denied', () => {
  const fx = makeFixture();
  try {
    for (const mode of ['deny', 'rewrite', 'hint']) {
      const e = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: mode, CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0', CLAUDE_CODE_REMOTE: 'true' });
      const r = runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: e });
      assert.equal(r.status, 0, mode);
      assert.equal(r.json, null, `${mode}: no decision, no rewrite, no message`);
    }
    assert.deepEqual(gateRows(fx), [], 'the gate logged nothing');
    const local = runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0', CLAUDE_CODE_REMOTE: 'false' }) });
    assert.equal(local.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(local.json.hookSpecificOutput.permissionDecisionReason, /resource-queue\.mjs/);
  } finally { fx.cleanup(); }
});

test('hook: a queue-wrapped run writes one `queued` row in every gate mode (the handled signal of a denial in deny mode); ordinary commands write none', () => {
  const queued = "node 'C:/x/resource-queue.mjs' run --class vitest-full --label vitest-full --shell bash -- 'npx vitest run'";
  const fx = makeFixture();
  try {
    for (const mode of ['deny', 'rewrite', 'hint']) {
      const before = gateRows(fx).length;
      const r = runHook('hooks/bash-tail.mjs', pl(queued), { env: env(fx, { CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0', CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: mode }) });
      assert.equal(r.json, null, `${mode}: the command passes untouched`);
      const rows = gateRows(fx).slice(before);
      assert.equal(rows.length, 1, `${mode}: one row`);
      assert.equal(rows[0].event, 'queued'); assert.equal(rows[0].mode, mode); assert.deepEqual(rows[0].classes, ['vitest-full']);
      assert.equal(rows[0].tool, 'Bash'); assert.equal(rows[0].command_chars, queued.length); assert.equal(rows[0].run_in_background, false);
      assert.ok(!JSON.stringify(rows).includes('npx vitest'), 'the command text is never logged');
    }
    const before = gateRows(fx).length;
    for (const c of ['ls -la', 'git status', 'echo "npm ci"', 'RESOURCE_QUEUE=0 npm ci', 'node scripts/ci-local.mjs']) runHook('hooks/bash-tail.mjs', pl(c), { env: env(fx, { CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' }) });
    assert.equal(gateRows(fx).length, before, 'ordinary commands write no gate row');
    // off: the gate does nothing at all, so no row
    runHook('hooks/bash-tail.mjs', pl(queued), { env: env(fx, { CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0', CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off' }) });
    assert.equal(gateRows(fx).length, before);
  } finally { fx.cleanup(); }
});

test('decision: a queue-wrapped command is { action: none, queued: true } with the wrapper classes; a heavy command is not queued', async () => {
  const d = await dec("node 'C:/x/resource-queue.mjs' run --class vitest-full --label vitest-full --shell bash -- 'npx vitest run'", { mode: 'deny' });
  assert.deepEqual([d.action, d.queued, d.classes], ['none', true, ['vitest-full']]);
  const ps = await dec("$env:AC_RQ_COMMAND = 'cargo test'; node 'C:/x/resource-queue.mjs' run --class test-suite --label test-suite --shell powershell", { mode: 'deny', shell: 'powershell' });
  assert.deepEqual([ps.action, ps.queued, ps.classes], ['none', true, ['test-suite']]);
  assert.equal((await dec("node 'C:/x/resource-queue.mjs' run --resource box:8 -- npm test", { mode: 'deny' })).queued, true);
  assert.equal((await dec('ls -la', { mode: 'deny' })).queued, undefined);
});

test('hook: never touches a command that is not heavy, one already queued, ci-local, or an opt-out', () => {
  const fx = makeFixture();
  try {
    const e = env(fx, { CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' });
    for (const c of [
      'ls -la', 'git status', 'npx vitest run src/a.test.ts', 'echo "npm ci"', 'node scripts/ci-local.mjs',
      "node 'C:/x/resource-queue.mjs' run --class install -- 'npm ci'", 'RESOURCE_QUEUE=0 npm ci', 'npm install lodash',
    ]) {
      const r = runHook('hooks/bash-tail.mjs', pl(c), { env: e });
      assert.equal(r.json, null, c);
    }
    assert.equal(runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: { ...e, RESOURCE_QUEUE: '0' } }).json, null, 'RESOURCE_QUEUE=0 in the environment');
    assert.equal(runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: { ...e, AC_RESOURCE_LEASE: 'lease-1' } }).json, null, 'nested inside a queued run');
    assert.equal(runHook('hooks/bash-tail.mjs', pl('npm ci', { session_id: 'served:abc' }), { env: e }).json, null, 'a served (remote) call');
    assert.equal(runHook('hooks/bash-tail.mjs', { ...pl('npm ci'), tool_name: 'Read' }, { env: e }).json, null);
  } finally { fx.cleanup(); }
});

// --- composition with the bash-tail rewrite --------------------------------------

test('compose: gate rewrite and output tail both survive in ONE updatedInput', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', pl('cd app && npm ci', {}, { description: 'd', timeout: 5000 }), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' }) });
    const u = r.json.hookSpecificOutput.updatedInput;
    assert.ok(u.command.includes('[ac-bash-tail]'), 'the output tail wrapped the command');
    assert.match(u.command, /cd app && node '.*resource-queue\.mjs' run --class install --label install --shell bash -- 'npm ci'/, 'the gate wrapped the line after its leading cd, inside the tail wrapper');
    assert.equal(u.description, 'd');
    assert.equal(u.timeout, 5000);
    assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(readJsonl(join(fx.stateDir, 'telemetry', 'bash-tail.jsonl'))[0].event, 'wrapped');
    assert.equal(gateRows(fx)[0].event, 'rewritten');
  } finally { fx.cleanup(); }
});

test('compose: with the tail off, or a background run, only the gate rewrite is applied', () => {
  const fx = makeFixture();
  try {
    const e = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' });
    const noTail = runHook('hooks/bash-tail.mjs', pl('npm ci'), { env: { ...e, CLAUDE_PLUGIN_OPTION_BASH_TAIL: '0' } });
    assert.ok(!noTail.json.hookSpecificOutput.updatedInput.command.includes('[ac-bash-tail]'));
    assert.ok(noTail.json.hookSpecificOutput.updatedInput.command.includes('resource-queue.mjs'));
    const bg = runHook('hooks/bash-tail.mjs', pl('npm ci', {}, { run_in_background: true }), { env: e });
    assert.ok(!bg.json.hookSpecificOutput.updatedInput.command.includes('[ac-bash-tail]'), 'a background command is not tailed');
    assert.equal(bg.json.hookSpecificOutput.updatedInput.run_in_background, true);
    assert.ok(bg.json.hookSpecificOutput.updatedInput.command.includes('resource-queue.mjs'));
    const piped = runHook('hooks/bash-tail.mjs', pl('npm ci | tail -2'), { env: e });
    assert.match(piped.json.hookSpecificOutput.updatedInput.command, /--shell bash -- 'npm ci \| tail -2'$/, 'piped: tail declines, the gate wraps the whole line');
  } finally { fx.cleanup(); }
});

test('compose: a command that is only tail-eligible is rewritten exactly as before (gate has no effect)', () => {
  const fx = makeFixture();
  try {
    const off = runHook('hooks/bash-tail.mjs', pl('mypy src'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' }) });
    const base = runHook('hooks/bash-tail.mjs', pl('pytest -x'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off' }) });
    assert.ok(off.json.hookSpecificOutput.updatedInput.command.includes('[ac-bash-tail]'));
    assert.ok(!off.json.hookSpecificOutput.updatedInput.command.includes('resource-queue'));
    assert.equal(off.json.hookSpecificOutput.additionalContext, undefined);
    assert.equal(base.json.hookSpecificOutput.updatedInput.command.includes('[ac-bash-tail]'), true);
  } finally { fx.cleanup(); }
});

test('compose: the rewritten command, run in real bash through the real queue, keeps the exit code and leaves the ledger empty', { skip: !HAVE_BASH && 'bash unavailable' }, () => {
  const fx = makeFixture();
  try {
    const bin = join(fx.dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nseq 1 300\necho BUILD-BROKE >&2\nexit 7\n', { mode: 0o755 });
    const ledger = join(fx.dir, 'ledger');
    const lock = join(fx.dir, 'lock');
    const hookEnv = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' });
    const r = runHook('hooks/bash-tail.mjs', pl('npm test'), { env: hookEnv });
    const cmd = r.json.hookSpecificOutput.updatedInput.command;
    assert.ok(cmd.includes('[ac-bash-tail]') && cmd.includes('resource-queue.mjs'));
    const sep = process.platform === 'win32' ? ';' : ':';
    const w = spawnSync(BASH, ['-c', cmd], {
      encoding: 'utf8', windowsHide: true, timeout: 60000,
      env: {
        ...queueFreeEnv(), PATH: `${bin.replace(/\\/g, '/')}${sep}${NODE_PATH}`, CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: lock,
        AGENT_COMPANION_HOME_OVERRIDE: fx.dir, CLAUDE_CONFIG_DIR: join(fx.dir, '.claude'),
      },
    });
    assert.equal(w.status, 7, `exit code passes through both wrappers: ${w.stderr}`);
    assert.ok(w.stdout.includes('BUILD-BROKE'), 'the failing output reached the tail');
    const leftovers = existsSync(ledger) ? readdirSync(ledger).filter((f) => /^(lease|ticket)-/.test(f) && !/\.(act|cleared)$/.test(f)) : [];
    assert.deepEqual(leftovers, [], 'the lease was released when the command exited');
  } finally { fx.cleanup(); }
});

// --- cost ------------------------------------------------------------------------

test('cost: classifying a plain command is far below a millisecond', async () => {
  const cmds = ['ls -la', 'git status', 'cd app && git diff --stat', 'node script.mjs', 'echo hello world', 'cat package.json | head -5', 'grep -rn "foo" src'];
  const t0 = performance.now();
  const N = 2000;
  for (let i = 0; i < N; i += 1) for (const c of cmds) classifyCommand(c, { cwd: CWD, ...NOFS });
  const per = (performance.now() - t0) / (N * cmds.length);
  assert.ok(per < 0.5, `${per.toFixed(4)} ms per command`);
});

// --- widened classifier: build and test-suite classes, more toolchains ------------------------

const WIDE_MATCH = [
  ['xcodebuild -scheme Demo build', 'build'],
  ['xcodebuild test -scheme Demo', 'build'],
  ['cargo build --release', 'build'],
  ['cargo +nightly check', 'build'],
  ['cargo clippy --all-targets', 'build'],
  ['cargo test', 'test-suite'],
  ['cargo nextest run', 'test-suite'],
  ['dotnet build Demo.sln', 'build'],
  ['dotnet publish -c Release', 'build'],
  ['dotnet test', 'test-suite'],
  ['msbuild Demo.sln /m', 'build'],
  ['go build ./...', 'build'],
  ['go vet ./...', 'build'],
  ['go test ./...', 'test-suite'],
  ['pytest', 'test-suite'],
  ['pytest tests/', 'test-suite'],
  ['pytest -x -q', 'test-suite'],
  ['python -m pytest', 'test-suite'],
  ['python3 -m pytest -k slow tests', 'test-suite'],
  ['jest', 'vitest-full'],
  ['npx jest --coverage', 'vitest-full'],
  ['mvn package', 'gradle'],
  ['./mvnw verify', 'gradle'],
  ['mvnd clean install', 'gradle'],
  ['docker build -t demo .', 'build'],
  ['docker buildx build .', 'build'],
  ['docker compose up -d', 'build'],
  ['docker compose build', 'build'],
  ['docker-compose up -d', 'build'],
  ['docker compose up --build --detach', 'build'],
  ['docker compose up --wait', 'build'],
  ['vite build', 'build'],
  ['npx quasar build', 'build'],
  ['nuxt build', 'build'],
  ['nuxi generate', 'build'],
  ['next build', 'build'],
  ['webpack', 'build'],
  ['webpack build --mode production', 'build'],
  ['npm run build', 'build'],
  ['pnpm build', 'build'],
  ['yarn build:prod', 'build'],
  ['npm run build:web', 'build'],
  ['npm run build -w web', 'build'], // before any --, npm reads -w as a workspace, not a watcher
  ['npm run e2e', 'e2e'],
  ['npm run e2e:ci', 'e2e'],
  ['pnpm test:e2e:smoke', 'e2e'],
];

const WIDE_NEAR_MISS = [
  'xcodebuild -version', 'xcodebuild -showsdks', 'xcodebuild -list',
  'cargo --version', 'cargo fmt', 'cargo test --help', 'cargo new demo', 'cargo run',
  'dotnet --help', 'dotnet --version', 'dotnet new console', 'dotnet clean',
  'msbuild /version',
  'go env', 'go version', 'go fmt ./...', 'go mod tidy',
  'pytest tests/test_demo.py', 'pytest tests/test_demo.py::test_one', 'pytest --version', 'pytest --collect-only', 'python -m pytest tests/test_demo.py', 'python script.py',
  'jest --listTests', 'jest --findRelatedTests src/a.js', 'jest --version',
  'mvn --version', 'mvn -v', 'mvn', './mvnw --help',
  'docker ps', 'docker images', 'docker run --rm demo', 'docker compose ps', 'docker compose down', 'docker buildx ls', 'docker build --help',
  'vite --help', 'vite', 'vite dev', 'next dev', 'next --version', 'nuxt dev', 'nuxi prepare', 'webpack serve', 'webpack --watch', 'webpack --version',
  'npm run build:watch', 'npm run dev', 'npm run build:stub', 'npm run buildinfo', 'npm run rebuild-docs',
  // run until stopped: a foreground compose up, a watch flag on any bundler or build script
  'docker-compose up', 'docker compose up', 'docker compose up --build', 'vite build --watch', 'vite build -w', 'next build --watch', 'nuxt build --watch',
  'npm run build -- --watch', 'pnpm build --watch', 'yarn build -- -w',
  'npm run e2e:install', 'npm run e2e:report', 'npm run test:e2e:codegen', 'npm run e2e:ui',
  'echo "cargo test"', 'cat Cargo.toml', 'grep -rn "docker build" docs',
];

test('classify: every new toolchain entry matches, with the class it is weighed as', () => {
  for (const [c, cls] of WIDE_MATCH) assert.deepEqual(classes(c), [cls], c);
});

test('classify: the same tools stay light for version, help, listing, a single test file and dev servers', () => {
  for (const c of WIDE_NEAR_MISS) assert.equal(heavy(c), false, c);
});

test('classify: build and test-suite exist in the shipped rules, build lighter than test-suite', async () => {
  const rules = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'resource-rules.json'), 'utf8'));
  const byId = Object.fromEntries(rules.classes.map((c) => [c.id, c]));
  assert.ok(byId.build && byId['test-suite']);
  assert.ok(byId.build.box > 0 && byId.build.box < byId['test-suite'].box);
  const d = await dec('cargo test', { mode: 'deny' });
  assert.equal(d.action, 'deny');
  assert.deepEqual(d.classes, ['test-suite']);
  assert.match(d.text, /run_in_background: true/, 'a test suite gets the background advice');
  const b = await dec('cargo build', { mode: 'deny' });
  assert.deepEqual(b.classes, ['build']);
  assert.doesNotMatch(b.text, /run_in_background/);
});

test('classify: a build or test segment inside a longer line is found, and one already queued is not', () => {
  assert.deepEqual(classes('cd svc && cargo test && echo ok'), ['test-suite']);
  assert.deepEqual(classes('cargo build; go test ./...'), ['build', 'test-suite']);
  assert.equal(heavy('RESOURCE_QUEUE=0 cargo test'), false);
  assert.equal(heavy("node 'C:/Users/me/.claude/agent-companion/bin/resource-queue.mjs' run --class build --label build --shell bash -- 'cargo build'"), false);
});

// --- the miss: .\gradlew.bat build under PowerShell ---------------------------------------------

const psClasses = (command, fs = NOFS, cwd = CWD) => classifyCommand(command, { cwd, shell: 'powershell', ...fs }).heavy.map((h) => h.class);

test('classify (PowerShell): a backslash is a path separator, so .\\gradlew.bat build is gradle', () => {
  // The first smoke run printed [] for this: the one-liner went through a shell that ate the backslash
  // (".gradlew.bat"). The classifier itself reads .\gradlew.bat as ./gradlew.bat under shell 'powershell'.
  assert.deepEqual(psClasses('.\\gradlew.bat build'), ['gradle']);
  assert.deepEqual(psClasses('.\\gradlew.bat assembleDebug; echo hi'), ['gradle']);
  assert.deepEqual(psClasses('cd app; .\\gradlew.bat build'), ['gradle']);
  assert.deepEqual(psClasses('& .\\gradlew.bat build'), ['gradle'], 'the call operator');
  assert.deepEqual(psClasses('C:\\work\\app\\gradlew.bat bundleRelease'), ['gradle']);
  assert.deepEqual(psClasses('.\\gradlew.bat --version'), []);
  // The same text under Bash is not a gradle call (the backslash escapes the g): the shell decides.
  assert.deepEqual(classes('.\\gradlew.bat build'), []);
});

test('classify (PowerShell): the toolchain table is the same, the backtick is an escape, not a quote', () => {
  for (const [c, cls] of WIDE_MATCH) assert.deepEqual(psClasses(c), [cls], c);
  for (const c of WIDE_NEAR_MISS) assert.deepEqual(psClasses(c), [], c);
  assert.deepEqual(psClasses('cargo `\ntest'), ['test-suite'], 'a backtick continuation');
  assert.deepEqual(psClasses('npm ci; npm run build'), ['install', 'build']);
  assert.deepEqual(psClasses('Write-Output "cargo test"'), [], 'quoted text');
  assert.deepEqual(psClasses('$env:RESOURCE_QUEUE = 0; cargo test'), ['test-suite'], 'opt-out is handled by the decision, see below');
});

// --- the PowerShell gate: deny text, rewrite string, opt-out ------------------------------------

const psDec = (command, opts = {}) => dec(command, { shell: 'powershell', ...opts });

test('decision (PowerShell): deny carries the queued command as a PowerShell line, not a bash one', async () => {
  const d = await psDec('.\\gradlew.bat assembleDebug', { mode: 'deny' });
  assert.equal(d.action, 'deny');
  assert.deepEqual(d.classes, ['gradle']);
  assert.match(d.text, /^\$env:AC_RQ_COMMAND = '\.\\gradlew\.bat assembleDebug'; node '.*resource-queue\.mjs' run --class gradle --label gradle --shell powershell$/m);
  assert.doesNotMatch(d.text, /--shell bash/);
});

test('decision (PowerShell): rewrite quotes the line (a single quote doubles), keeps a leading cd outside, one wrap for the whole line', async () => {
  const q = await psDec("Write-Output 'it''s'; cargo test", { mode: 'rewrite' });
  assert.equal(q.action, 'rewrite');
  assert.match(q.command, /^\$env:AC_RQ_COMMAND = 'Write-Output ''it''''s''; cargo test'; node '.*resource-queue\.mjs' run --class test-suite --label test-suite --shell powershell$/);
  const cd = await psDec('cd app; cargo build', { mode: 'rewrite' });
  assert.equal(cd.action, 'rewrite');
  assert.match(cd.command, /^cd app; \$env:AC_RQ_COMMAND = 'cargo build'; node '.*resource-queue\.mjs' run --class build --label build --shell powershell$/);
  const cdAnd = await psDec('cd app && cargo build', { mode: 'rewrite' });
  assert.match(cdAnd.command, /^cd app && \$env:AC_RQ_COMMAND = 'cargo build'; node /);
});

test('decision (PowerShell): a directory change after the first step is denied, not rewritten (it would not last past the call)', async () => {
  const d = await psDec('cargo build; Set-Location ..; cargo test', { mode: 'rewrite' });
  assert.equal(d.action, 'deny');
  assert.match(d.text, /not rewritten: it changes directory/);
  const d2 = await psDec('cargo build; cd ..; cargo test', { mode: 'rewrite' });
  assert.equal(d2.action, 'deny');
  assert.equal(wrapLosesCwd('cargo build; Set-Location ..', 'powershell'), true);
  assert.equal(wrapLosesCwd('cd app; cargo build', 'powershell'), false);
});

test('decision (PowerShell): $env:RESOURCE_QUEUE = 0 opts out; a bash RESOURCE_QUEUE=0 prefix does not mean that in PowerShell', async () => {
  for (const c of ['$env:RESOURCE_QUEUE = 0; cargo test', '$env:RESOURCE_QUEUE=0; cargo test', "$env:RESOURCE_QUEUE = '0'; cargo test"]) {
    assert.equal((await psDec(c, { mode: 'deny' })).action, 'none', c);
  }
  assert.equal((await psDec('$env:RESOURCE_QUEUE = 1; cargo test', { mode: 'deny' })).action, 'deny');
  assert.equal((await psDec('cargo test', { mode: 'deny', env: { RESOURCE_QUEUE: '0' } })).action, 'none', 'the process environment still works');
  assert.equal((await psDec('cargo test', { mode: 'off' })).action, 'none');
  assert.equal((await psDec('Get-ChildItem', { mode: 'deny' })).action, 'none');
});

test('decision (PowerShell): a line already in the queue passes through', async () => {
  const line = "$env:AC_RQ_COMMAND = 'cargo test'; node 'C:/Users/me/.claude/agent-companion/bin/resource-queue.mjs' run --class test-suite --label test-suite --shell powershell";
  assert.equal((await psDec(line, { mode: 'deny' })).action, 'none');
});

// --- the PowerShell hook: rewrite is OFF by default (fail closed) ---------------------------------

const psl = (command, extra = {}, input = {}) => pl(command, { tool_name: 'PowerShell', ...extra }, input);

test('hook (PowerShell): deny mode refuses a heavy command with the queued command in the reason', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', psl('.\\gradlew.bat build'), { env: env(fx) });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /\$env:AC_RQ_COMMAND = '\.\\gradlew\.bat build'; node '.*resource-queue\.mjs' run --class gradle .*--shell powershell/);
    assert.equal(out.updatedInput, undefined);
    const rows = gateRows(fx);
    assert.equal(rows[0].event, 'denied');
    assert.equal(rows[0].tool, 'PowerShell');
    assert.ok(!JSON.stringify(rows).includes('gradlew'), 'the command text is never logged');
  } finally { fx.cleanup(); }
});

test('hook (PowerShell): rewrite mode FAILS CLOSED by default (a deny with the queue command), since no document says PowerShell applies updatedInput', () => {
  const fx = makeFixture();
  try {
    const e = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' });
    const r = runHook('hooks/bash-tail.mjs', psl('cargo test'), { env: e });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny', 'never an unqueued run if the rewrite were ignored');
    assert.equal(out.updatedInput, undefined);
    assert.match(out.permissionDecisionReason, /\$env:AC_RQ_COMMAND = 'cargo test'; node '.*resource-queue\.mjs' run --class test-suite/);
  } finally { fx.cleanup(); }
});

test('hook (PowerShell): with resource_gate_powershell_rewrite on, rewrite mode returns ONE updatedInput with the other fields intact', () => {
  const fx = makeFixture();
  try {
    const e = env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite', CLAUDE_PLUGIN_OPTION_RESOURCE_GATE_POWERSHELL_REWRITE: 'true' });
    const r = runHook('hooks/bash-tail.mjs', psl('cargo test', {}, { timeout: 90000, description: 'run tests' }), { env: e });
    const out = r.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.match(out.updatedInput.command, /^\$env:AC_RQ_COMMAND = 'cargo test'; node '.*resource-queue\.mjs' run --class test-suite --label test-suite --shell powershell$/);
    assert.equal(out.updatedInput.timeout, 90000);
    assert.equal(out.updatedInput.description, 'run tests');
    // the option is for PowerShell only: a Bash rewrite never depended on it
    const b = runHook('hooks/bash-tail.mjs', pl('cargo test'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'rewrite' }) });
    assert.match(b.json.hookSpecificOutput.updatedInput.command, /--shell bash -- .*cargo test/s); // a Bash rewrite, not a PowerShell one
    // and the permission-mode limit still applies on top
    const d = runHook('hooks/bash-tail.mjs', psl('cargo test', { permission_mode: 'default' }), { env: e });
    assert.equal(d.json.hookSpecificOutput.permissionDecision, 'deny');
  } finally { fx.cleanup(); }
});

test('hook (PowerShell): no output tail (that rewrite is Bash-only); light commands and the opt-out pass untouched', () => {
  const fx = makeFixture();
  try {
    const e = env(fx);
    for (const c of ['Get-ChildItem', 'cargo --version', '$env:RESOURCE_QUEUE = 0; cargo test', 'pytest tests/test_demo.py']) {
      const r = runHook('hooks/bash-tail.mjs', psl(c), { env: e });
      assert.equal(r.stdout.trim(), '', c);
    }
    // a command the Bash tail would rewrite is left alone under PowerShell
    const t = runHook('hooks/bash-tail.mjs', psl('npm test'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off' }) });
    assert.equal(t.stdout.trim(), '');
  } finally { fx.cleanup(); }
});

test('hook (PowerShell): other tools are still ignored', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', pl('cargo test', { tool_name: 'Monitor' }), { env: env(fx) });
    assert.equal(r.stdout.trim(), '');
  } finally { fx.cleanup(); }
});

test('plugin.json: resource_gate_powershell_rewrite is declared, boolean, off by default', () => {
  const pj = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const o = pj.userConfig ?? {};
  const decl = o.resource_gate_powershell_rewrite ?? pj.resource_gate_powershell_rewrite;
  assert.ok(decl, 'declared');
  assert.equal(decl.type, 'boolean');
  assert.equal(decl.default, false);
});

// --- hooks.json: who sees PowerShell calls ------------------------------------------------------------

function hooksFor(tool) {
  const hj = hooksConfig();
  const found = [];
  for (const g of hj.hooks?.PreToolUse ?? []) {
    if (!g.matcher || !new RegExp(g.matcher).test(tool)) continue;
    for (const h of g.hooks ?? []) found.push(...(h.args ?? []).filter((a) => /\.mjs/.test(a)).map((a) => a.replace(/^.*\$\{CLAUDE_PLUGIN_ROOT\}[\\/]/, '')));
  }
  return found;
}

test('hooks.json: bash-tail.mjs (the gate) is registered for PowerShell as well as Bash', () => {
  assert.ok(hooksFor('Bash').some((a) => /bash-tail\.mjs$/.test(a)));
  assert.ok(hooksFor('PowerShell').some((a) => /bash-tail\.mjs$/.test(a)));
  assert.ok(!hooksFor('Read').some((a) => /bash-tail\.mjs$/.test(a)));
});

test('hooks.json: of the PreToolUse hooks that see PowerShell, only bash-tail.mjs can return updatedInput (one survives a call)', () => {
  const scripts = hooksFor('PowerShell');
  assert.ok(scripts.length >= 2);
  for (const s of scripts) {
    if (/bash-tail\.mjs$/.test(s)) continue;
    const text = readFileSync(join(PLUGIN_ROOT, s), 'utf8');
    assert.ok(!/updatedInput/.test(text), `${s} must not return updatedInput for PowerShell`);
  }
});

// --- banned commands ---------------------------------------------------------------------------------------

test('banned: an empty infinite loop is refused in every shell form, with the affinity advice', () => {
  for (const c of [
    'for(;;){}', 'for (;;) {}', 'for ( ; ; ) { }', 'while(true){}', 'while (true) {}', 'while (1) {}', 'while(1){}', 'while (true);', 'for(;;);',
    'node -e "while(true){}"', 'powershell -Command "while ($true) {}"; for(;;){}',
    "cat > spin.js <<'EOF'\nwhile (true) {}\nEOF\nnode spin.js",
    'echo "for(;;){}" > spin.js && node spin.js',
  ]) {
    const b = bannedCommand(c);
    assert.ok(b, c);
    assert.equal(b.rule, 'synthetic-load', c);
    assert.match(b.text, /ProcessorAffinity/);
  }
});

test('banned: taskkill by image name is refused (/IM, -IM, //IM, with .exe and in any case), by pid is not', () => {
  for (const c of ['taskkill /IM node.exe /F', 'taskkill /f /im node.exe', 'taskkill.exe /IM chrome.exe', 'cmd //c "taskkill //IM node.exe //F"', 'cd x && taskkill -IM java.exe']) {
    const b = bannedCommand(c);
    assert.ok(b, c);
    assert.equal(b.rule, 'kill-by-image-name', c);
    assert.match(b.text, /\/PID|Stop-Process -Id/);
  }
});

test('banned: near-misses are not (a loop with a body, a counted loop, a condition, taskkill by pid)', () => {
  for (const c of [
    'for (let i = 0; i < 3; i++) {}', 'for (const x of xs) { f(x) }', 'while (x) {}', 'while (!done) { step() }', 'while (true) { if (ok) break; sleep(1) }',
    'while true; do sleep 1; done', 'for i in 1 2 3; do echo $i; done',
    'taskkill /PID 1234', 'taskkill /PID 1234 /F', 'taskkill /F /PID 1234 /T', 'Stop-Process -Id 1234', 'echo timid', 'npm run build',
  ]) assert.equal(bannedCommand(c), null, c);
});

test('banned: the decision denies in every gate mode but off, even with the opt-outs, and the hook carries the reason', async () => {
  for (const mode of ['deny', 'rewrite', 'hint']) {
    for (const shell of ['bash', 'powershell']) {
      const d = await dec('for(;;){}', { mode, shell });
      assert.equal(d.action, 'deny', `${mode}/${shell}`);
      assert.equal(d.banned, 'synthetic-load');
      assert.match(d.text, /ProcessorAffinity/);
    }
  }
  assert.equal((await dec('for(;;){}', { mode: 'off' })).action, 'none', 'off is off');
  assert.equal((await dec('RESOURCE_QUEUE=0 for(;;){}', { mode: 'deny' })).action, 'deny', 'not a queueing rule: the opt-out does not apply');
  assert.equal((await dec('while(true){}', { mode: 'deny', env: { RESOURCE_QUEUE: '0' } })).action, 'deny');
  assert.equal((await dec('while(true){}', { mode: 'deny', env: { AC_RESOURCE_LEASE: 'x' } })).action, 'deny');
  assert.equal((await dec('$env:RESOURCE_QUEUE = 0; taskkill /IM node.exe', { mode: 'deny', shell: 'powershell' })).banned, 'kill-by-image-name');
  assert.equal((await dec('taskkill /PID 12', { mode: 'deny' })).action, 'none');
  assert.equal((await dec('while (x) {}', { mode: 'deny' })).action, 'none');
});

test('banned: the hook denies for Bash and for PowerShell, even with RESOURCE_QUEUE=0 in the line', () => {
  const fx = makeFixture();
  try {
    for (const tool of ['Bash', 'PowerShell']) {
      const r = runHook('hooks/bash-tail.mjs', pl('RESOURCE_QUEUE=0 node -e "for(;;){}"', { tool_name: tool }), { env: env(fx) });
      assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny', tool);
      assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /ProcessorAffinity/);
      const k = runHook('hooks/bash-tail.mjs', pl('taskkill /IM node.exe /F', { tool_name: tool }), { env: env(fx) });
      assert.equal(k.json.hookSpecificOutput.permissionDecision, 'deny', tool);
      assert.match(k.json.hookSpecificOutput.permissionDecisionReason, /PID/);
    }
    const ok = runHook('hooks/bash-tail.mjs', pl('taskkill /PID 99999999'), { env: env(fx) });
    assert.equal(ok.stdout.trim(), '');
    const off = runHook('hooks/bash-tail.mjs', pl('for(;;){}'), { env: env(fx, { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE: 'off' }) });
    assert.equal(off.stdout.trim(), '');
  } finally { fx.cleanup(); }
});

// --- banned commands: scanned words, wider name forms, explicit escape (0.31.62 fix round) -----------------

test('banned: text that only mentions a ban is not a ban (grep, echo, a commit message, a heredoc body, do-while)', () => {
  for (const c of [
    'grep -rn "taskkill /IM" docs', 'echo "run taskkill /IM node.exe later"', 'git commit -m "docs: explain taskkill /IM and pkill"',
    "cat > notes.txt <<'EOF'\ntaskkill /IM node.exe\npkill -f demo\nEOF",
    "cat > loop.c <<'EOF'\nint main(void) { do { step(); } while (true);\n}\nEOF",
    'node -e "do { step() } while (true);"',
    'pkill --help', 'taskkill /PID 99', 'Stop-Process -Id 99', 'Get-Process -Id 99 | Stop-Process', 'wmic process where processid=99 delete', 'wmic cpu get name',
  ]) assert.equal(bannedCommand(c), null, c);
});

test('banned: kill-by-name forms beyond taskkill /IM are refused (Stop-Process -Name, pkill, killall, /FI IMAGENAME, wmic, inside a shell -c)', () => {
  for (const c of [
    'Stop-Process -Name demoapp -Force', 'stop-process -n demoapp', 'spps -Name demoapp', 'Get-Process demoapp | Stop-Process', 'gps -Name demoapp | Stop-Process -Force',
    'pkill -f demoapp', 'pkill demoapp', 'killall demoapp', 'sudo killall -9 demoapp', 'x=1 pkill demoapp',
    'taskkill /F /FI "IMAGENAME eq demoapp.exe"', 'taskkill /fi "imagename eq demoapp.exe" /f',
    'wmic process where name="demoapp.exe" delete', 'wmic process where "name like \'demo%\'" call terminate',
    'powershell -Command "Stop-Process -Name demoapp"', 'bash -c "pkill demoapp"', 'cmd /c taskkill /IM demoapp.exe', 'ls && (cd x; pkill demoapp)',
  ]) {
    const b = bannedCommand(c);
    assert.ok(b, c);
    assert.equal(b.rule, 'kill-by-image-name', c);
  }
});

test('banned: a do-while that ends in while(true); is fine, a spin loop after a block still is not', () => {
  assert.equal(bannedCommand('do { x() } while (true);'), null);
  assert.equal(bannedCommand('do { x() }\nwhile (1);'), null);
  assert.ok(bannedCommand('} while (true) {}'), 'a while with an empty body is never the end of a do-while');
  assert.ok(bannedCommand('if (a) { b() }\nwhile (true) {}'));
  assert.ok(bannedCommand('node -e "while(true);"'));
});

test('banned: AC_ALLOW_BANNED=1 is the explicit way around, from the environment or leading the command, and only that', async () => {
  assert.equal(bannedCommand('taskkill /IM demoapp.exe', { AC_ALLOW_BANNED: '1' }), null);
  assert.equal(bannedCommand('for(;;){}', { AC_ALLOW_BANNED: '1' }), null);
  assert.equal(bannedCommand('AC_ALLOW_BANNED=1 taskkill /IM demoapp.exe /F', {}), null);
  assert.equal(bannedCommand('FOO=1 AC_ALLOW_BANNED=1 pkill demoapp', {}), null);
  assert.equal(bannedCommand("$env:AC_ALLOW_BANNED = '1'; Stop-Process -Name demoapp", {}), null);
  assert.ok(bannedCommand('echo AC_ALLOW_BANNED=1; taskkill /IM demoapp.exe', {}), 'only a leading assignment counts');
  assert.ok(bannedCommand('taskkill /IM demoapp.exe', { AC_ALLOW_BANNED: '0' }));
  assert.ok(bannedCommand('taskkill /IM demoapp.exe', {}).text.includes('AC_ALLOW_BANNED=1'), 'the denial names the escape');
  assert.equal((await dec('AC_ALLOW_BANNED=1 pkill demoapp', { mode: 'deny' })).action, 'none');
  assert.equal((await dec('pkill demoapp', { mode: 'deny', env: { AC_ALLOW_BANNED: '1' } })).action, 'none');
  assert.equal((await dec('pkill demoapp', { mode: 'deny' })).banned, 'kill-by-image-name');
});

// --- push-gate and a pre-push hook that leases its own steps ------------------------

const SELF_LEASING_HOOK = '#!/bin/sh\nnode "$HOME/.claude/agent-companion/bin/resource-queue.mjs" run --class lint -- npm run lint\n';
const pushRules = (trust) => ({ classes: [{ id: 'push-gate', box: 8 }], claudeHome: '/nonexistent-home', ...(trust === undefined ? {} : { pushGate: { trustSelfLeasingHooks: trust } }) });
const pushDec = (fs, rules, cwd = CWD) => gateDecision('git push -u origin feat/x', { cwd, mode: 'deny', env: { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' }, rulesInline: rules, ...fs });

test('push-gate: a husky hooksPath hook that leases its own steps takes no outer lease', async () => {
  const fs = fakeFs({ '/work/app/.husky/pre-push': SELF_LEASING_HOOK, '/work/app/.git/config': '[core]\n\thooksPath = .husky\n' }, ['/work/app/.git']);
  assert.deepEqual(classes('git push', fs), ['push-gate']); // the classifier still sees it ...
  const d = await pushDec(fs, pushRules());
  assert.equal(d.action, 'none'); // ... the decision drops it, with one line saying why
  assert.deepEqual(d.classes, []);
  assert.match(d.note, /pre-push hook leases its own steps/);
});

test('push-gate: a plain .git/hooks/pre-push without the queue is gated as before', async () => {
  const fs = fakeFs({ '/work/app/.git/hooks/pre-push': '#!/bin/sh\nnpm test\n' }, ['/work/app/.git']);
  const d = await pushDec(fs, pushRules());
  assert.equal(d.action, 'deny');
  assert.deepEqual(d.classes, ['push-gate']);
  assert.equal(d.note, undefined);
});

test('push-gate: a .git/hooks/pre-push that does lease its own steps takes no outer lease', async () => {
  const fs = fakeFs({ '/work/app/.git/hooks/pre-push': SELF_LEASING_HOOK }, ['/work/app/.git']);
  assert.equal((await pushDec(fs, pushRules())).action, 'none');
});

test('push-gate: no hook at all is not gated, no note', async () => {
  const d = await pushDec(fakeFs({}, ['/work/app/.git']), pushRules());
  assert.deepEqual(d, { action: 'none', classes: [] });
});

test('push-gate: a worktree finds the hook in the common git dir', async () => {
  const wt = (hook) => fakeFs({
    '/main/.git/hooks/pre-push': hook,
    '/main/.git/worktrees/wt/commondir': '../..\n',
    '/work/app/.git': 'gitdir: /main/.git/worktrees/wt\n',
  }, ['/main/.git']);
  const plain = await pushDec(wt('#!/bin/sh\nnpm test\n'), pushRules());
  assert.equal(plain.action, 'deny');
  assert.deepEqual(plain.classes, ['push-gate']);
  const leasing = await pushDec(wt(SELF_LEASING_HOOK), pushRules());
  assert.equal(leasing.action, 'none');
  assert.match(leasing.note, /leases its own steps/);
});

test('push-gate: a worktree with core.hooksPath in the common config reads that hook', async () => {
  const fs = fakeFs({
    '/main/.git/config': '[core]\n\thooksPath = .husky\n',
    '/work/app/.husky/pre-push': SELF_LEASING_HOOK,
    '/main/.git/worktrees/wt/commondir': '../..\n',
    '/work/app/.git': 'gitdir: /main/.git/worktrees/wt\n',
  }, ['/main/.git']);
  assert.equal((await pushDec(fs, pushRules())).action, 'none');
});

test('push-gate: pushGate.trustSelfLeasingHooks false keeps the outer lease', async () => {
  const fs = fakeFs({ '/work/app/.husky/pre-push': SELF_LEASING_HOOK }, ['/work/app/.git']);
  const d = await pushDec(fs, pushRules(false));
  assert.equal(d.action, 'deny');
  assert.deepEqual(d.classes, ['push-gate']);
  assert.equal((await pushDec(fs, pushRules(true))).action, 'none');
});

test('push-gate: the shipped rules turn the switch on', async () => {
  const rules = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'resource-rules.json'), 'utf8'));
  assert.equal(rules.pushGate.trustSelfLeasingHooks, true);
});

test('push-gate: core.hooksPath from the repo config finds a hook outside the conventional folders', async () => {
  const fs = fakeFs({ '/work/app/scripts/hooks/pre-push': SELF_LEASING_HOOK, '/work/app/.git/config': '[core]\n\thooksPath = scripts/hooks\n' }, ['/work/app/.git']);
  assert.equal((await pushDec(fs, pushRules())).action, 'none');
  const bare = fakeFs({ '/work/app/scripts/hooks/pre-push': SELF_LEASING_HOOK }, ['/work/app/.git']);
  assert.deepEqual(await pushDec(bare, pushRules()), { action: 'none', classes: [] }, 'without the config the hook is not found');
});

test('push-gate: a comment that names the queue does not count; a push inside bash -c keeps the flag', async () => {
  const comment = fakeFs({ '/work/app/.husky/pre-push': '#!/bin/sh\n# see resource-queue docs\nnpm test\n' }, ['/work/app/.git']);
  assert.equal((await pushDec(comment, pushRules())).action, 'deny');
  const fs = fakeFs({ '/work/app/.husky/pre-push': SELF_LEASING_HOOK }, ['/work/app/.git']);
  const d = await gateDecision("bash -c 'git push origin x'", { cwd: CWD, mode: 'deny', env: { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' }, rulesInline: pushRules(), ...fs });
  assert.equal(d.action, 'none');
  assert.match(d.note, /leases its own steps/);
});

// --- 0.36.7: a wrapped node --test runs at the box its lease declares ----------------------------

const BOX_FLAG = '--test-concurrency="${AC_RESOURCE_BOX:-8}"';
const queuedBody = (command) => { const m = /--shell (?:bash|powershell) -- '([\s\S]*)'$/m.exec(command); return m ? m[1] : null; };

test('test concurrency: a whole-directory node --test is wrapped with the lease box, read where it runs, 8 as the fallback', async () => {
  const rw = await dec('node --test plugins/agent-companion/tests/', { mode: 'rewrite' });
  assert.equal(rw.action, 'rewrite');
  assert.deepEqual(rw.classes, ['node-test-full']);
  assert.equal(queuedBody(rw.command), `node --test ${BOX_FLAG} plugins/agent-companion/tests/`);
  // The leading cd stays outside; options before --test and a glob work the same.
  const cd = await dec('cd plugins/agent-companion && node --import ./x.mjs --test tests/*.test.mjs', { mode: 'rewrite' });
  assert.ok(cd.command.startsWith('cd plugins/agent-companion && node '), cd.command);
  assert.equal(queuedBody(cd.command), `node --import ./x.mjs --test ${BOX_FLAG} tests/*.test.mjs`);
  // Deny mode shows the same command.
  const deny = await dec('node --test tests/', { mode: 'deny' });
  assert.ok(deny.text.includes(BOX_FLAG), deny.text);
});

test('test concurrency: only the node --test segment changes, in a line with other heavy commands', async () => {
  const rw = await dec('npm ci && node --test tests/ && npx vitest run', { mode: 'rewrite' });
  assert.equal(rw.action, 'rewrite');
  assert.equal(queuedBody(rw.command), `npm ci && node --test ${BOX_FLAG} tests/ && npx vitest run ${WORKERS_FLAG}`);
  const two = await dec('node --test tests/ && node --test other/', { mode: 'rewrite' });
  assert.equal(queuedBody(two.command), `node --test ${BOX_FLAG} tests/ && node --test ${BOX_FLAG} other/`);
});

test('test concurrency: a concurrency already on the command line is left alone, in every spelling', async () => {
  for (const c of [
    'node --test --test-concurrency=2 tests/',
    'node --test --test-concurrency 2 tests/',
    'node --test-concurrency=2 --test tests/',
    'node --test tests/ --test-concurrency=4',
  ]) {
    const rw = await dec(c, { mode: 'rewrite' });
    assert.equal(rw.action, 'rewrite', c);
    assert.equal(queuedBody(rw.command), c, `untouched: ${c}`);
  }
});

test('test concurrency: not a node --test runner, or --test not an option of node itself, is untouched', async () => {
  for (const c of ['npm ci', 'cargo test']) {
    const rw = await dec(c, { mode: 'rewrite' });
    assert.equal(rw.action, 'rewrite', c);
    assert.equal(queuedBody(rw.command), c, c);
  }
  // node --test inside a shell string, --test as the argument of a script, a quoted --test: no flag is guessed.
  for (const c of ["bash -c 'node --test tests/'", 'node build.mjs --test', 'node "--test" tests/']) {
    assert.equal(withTestConcurrency(c, 'bash', 8), c, c);
  }
  // No box size known: nothing is added. The old rewriteCommand call shape (no box lookup) is unchanged.
  assert.equal(withTestConcurrency('node --test tests/', 'bash', 0), 'node --test tests/');
  const f = classifyCommand('node --test tests/', { cwd: CWD, ...NOFS });
  assert.equal(queuedBody(rewriteCommand('node --test tests/', f.heavy, f.flags, '/x/rq.mjs', (cs) => cs[0])), 'node --test tests/');
});

test('test concurrency: quoting around the inserted flag is kept', () => {
  assert.equal(withTestConcurrency(`FOO="a b" node --test "my dir/" 'it'\\''s'`, 'bash', 8), `FOO="a b" node --test ${BOX_FLAG} "my dir/" 'it'\\''s'`);
  assert.equal(withTestConcurrency("node --test --test-name-pattern 'a b' tests/", 'bash', 8), `node --test ${BOX_FLAG} --test-name-pattern 'a b' tests/`);
  assert.equal(withTestConcurrency('node --test "unbalanced', 'bash', 8), 'node --test "unbalanced');
});

test('test concurrency (cmd.exe fallback): the resolved number is inserted, no ${VAR:-n} text', () => {
  assert.equal(withTestConcurrency('node --test tests/', 'cmd', 8), 'node --test --test-concurrency=8 tests/');
  assert.equal(withTestConcurrency('node --test tests/', 'cmd', 0), 'node --test tests/');
  assert.doesNotMatch(withTestConcurrency('node --test tests/', 'cmd', 8), /AC_RESOURCE_BOX/);
});

test('test concurrency (PowerShell): the flag reads $env:AC_RESOURCE_BOX with the class box as fallback, inside the single-quoted line', async () => {
  const rw = await psDec('node --test tests/', { mode: 'rewrite' });
  assert.equal(rw.action, 'rewrite');
  assert.ok(rw.command.startsWith("$env:AC_RQ_COMMAND = 'node --test --test-concurrency=$(if ($env:AC_RESOURCE_BOX) { $env:AC_RESOURCE_BOX } else { 8 }) tests/'; node '"), rw.command);
  const set = await psDec('node --test --test-concurrency=3 tests/', { mode: 'rewrite' });
  assert.ok(set.command.startsWith("$env:AC_RQ_COMMAND = 'node --test --test-concurrency=3 tests/'; node '"), set.command);
});

test('test concurrency: a push whose pre-push hook leases its own steps is not touched; a node --test next to it still is', async () => {
  const fs = fakeFs({ '/work/app/.husky/pre-push': SELF_LEASING_HOOK, '/work/app/.git/config': '[core]\n\thooksPath = .husky\n' }, ['/work/app/.git']);
  const env = { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' };
  const rules = { classes: [{ id: 'push-gate', box: 8 }, { id: 'node-test-full', box: 8 }], claudeHome: '/nonexistent-home' };
  const push = await gateDecision('git push origin x', { cwd: CWD, mode: 'rewrite', env, rulesInline: rules, ...fs });
  assert.equal(push.action, 'none', 'the self-leasing push takes no outer lease, so nothing is rewritten');
  assert.match(push.note, /leases its own steps/);
  const both = await gateDecision('node --test tests/ && git push origin x', { cwd: CWD, mode: 'rewrite', env, rulesInline: rules, ...fs });
  assert.equal(both.action, 'rewrite');
  assert.deepEqual(both.classes, ['node-test-full']);
  assert.equal(queuedBody(both.command), `node --test ${BOX_FLAG} tests/ && git push origin x`);
});

test('test concurrency: a quoted concurrency flag counts as set; npm test (no node word to extend) is left as it is', async () => {
  assert.equal(withTestConcurrency('node --test "--test-concurrency=4" tests/', 'bash', 8), 'node --test "--test-concurrency=4" tests/');
  const pkg = fakeFs({ '/work/app/package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  const rw = await dec('npm test', { mode: 'rewrite', ...pkg });
  assert.equal(rw.action, 'rewrite');
  assert.deepEqual(rw.classes, ['node-test-full']);
  assert.equal(queuedBody(rw.command), 'npm test', 'known gap: the script keeps node default concurrency');
});

// --- husky v9: core.hooksPath = .husky/_, a stub per hook that runs .husky/<hook> only if it exists ---

const HUSKY9_STUB = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n';
const husky9 = (real) => fakeFs({
  '/work/app/.husky/_/pre-push': HUSKY9_STUB,
  '/work/app/.husky/_/h': '#!/usr/bin/env sh\n',
  '/work/app/.git/config': '[core]\n\thooksPath = .husky/_\n',
  ...(real === undefined ? {} : { '/work/app/.husky/pre-push': real }),
}, ['/work/app/.git']);

test('push-gate: husky v9 with a real heavy .husky/pre-push is gated', async () => {
  const fs = husky9('#!/bin/sh\nnpm test\n');
  assert.deepEqual(classes('git push', fs), ['push-gate']);
  assert.equal((await pushDec(fs, pushRules())).action, 'deny');
});

test('push-gate: husky v9 with no .husky/pre-push (the stub runs nothing) is not gated', async () => {
  const fs = husky9();
  assert.deepEqual(classes('git push', fs), []);
  assert.equal((await pushDec(fs, pushRules())).action, 'none');
  assert.deepEqual(classes('git -c core.hooksPath=.husky/_ push', fakeFs({ '/work/app/.husky/_/pre-push': HUSKY9_STUB }, ['/work/app/.git'])), []);
});

test('push-gate: husky v9 with a light .husky/pre-push is not gated', () => {
  assert.deepEqual(classes('git push', husky9('#!/bin/sh\ngit lfs pre-push "$@"\n')), []);
});

test('push-gate: husky v9 with a self-leasing .husky/pre-push takes no outer lease', async () => {
  const fs = husky9(SELF_LEASING_HOOK);
  assert.deepEqual(classes('git push', fs), ['push-gate']);
  const d = await pushDec(fs, pushRules());
  assert.equal(d.action, 'none');
  assert.deepEqual(d.classes, []);
  assert.match(d.note, /pre-push hook leases its own steps/);
  assert.equal((await pushDec(fs, pushRules(false))).action, 'deny', 'the kill switch keeps the lease');
});

test('push-gate: a stub recognised by its body, not only by the folder name', () => {
  const fs = fakeFs({ '/work/app/cfg/hooks/pre-push': HUSKY9_STUB, '/work/app/cfg/pre-push': '#!/bin/sh\nnpm test\n', '/work/app/.git/config': '[core]\n\thooksPath = cfg/hooks\n' }, ['/work/app/.git']);
  assert.deepEqual(classes('git push', fs), ['push-gate']);
  const none = fakeFs({ '/work/app/cfg/hooks/pre-push': HUSKY9_STUB, '/work/app/.git/config': '[core]\n\thooksPath = cfg/hooks\n' }, ['/work/app/.git']);
  assert.deepEqual(classes('git push', none), []);
});

test('push-gate: with core.hooksPath set, git runs only that folder, so no fallback to .husky or .githooks', () => {
  const fs = fakeFs({ '/work/app/.husky/pre-push': '#!/bin/sh\nnpm test\n', '/work/app/.githooks/pre-push': '#!/bin/sh\nnpm test\n', '/work/app/.git/config': '[core]\n\thooksPath = elsewhere\n' }, ['/work/app/.git']);
  assert.deepEqual(classes('git push', fs), []);
  assert.deepEqual(classes('git -c core.hooksPath=elsewhere push', fs), []);
  assert.deepEqual(classes('git -c core.hooksPath=.githooks push', fs), ['push-gate'], 'a -c path that holds a hook still gates');
});

// --- pushGate.repos: a declared light push takes its own class -----------------------

const slashOf = (p) => resolve(p).replace(/\\/g, '/');
const LIGHT_HOOK = '#!/bin/sh\nnode scripts/check.mjs\n';
const lightRules = (repos, extra = {}) => ({
  classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }, { id: 'lint', box: 3 }],
  claudeHome: '/nonexistent-home', pushGate: { repos, ...extra },
});
const lightFs = (hook = LIGHT_HOOK, more = {}) => fakeFs({ '/work/app/.git/hooks/pre-push': hook, '/work/app/scripts/check.mjs': 'console.log("ok");\n', ...more }, ['/work/app/.git']);
const declared = { [slashOf('/work/app')]: 'push-light' };
const wtFs = (hook = LIGHT_HOOK, more = {}) => fakeFs({
  '/main/.git/hooks/pre-push': hook,
  '/main/.git/worktrees/wt/commondir': '../..\n',
  '/work/app/.git': 'gitdir: /main/.git/worktrees/wt\n',
  '/work/app/scripts/check.mjs': 'console.log("ok");\n',
  ...more,
}, ['/main/.git']);

test('push-light: a declared repository whose hook shows no end-to-end tooling takes push-light', async () => {
  const d = await pushDec(lightFs(), lightRules(declared));
  assert.deepEqual(d.classes, ['push-light']);
  assert.match(d.command, /--class push-light/);
  assert.doesNotMatch(d.command, /--class push-gate/);
});

test('push-light: a linked worktree matches the main checkout entry', async () => {
  const d = await pushDec(wtFs(), lightRules({ [slashOf('/main')]: 'push-light' }));
  assert.deepEqual(d.classes, ['push-light']);
  assert.match(d.command, /--class push-light/);
});

test('push-light: inside bash -c and with git -C', async () => {
  const inner = await gateDecision("bash -c 'git push'", { cwd: CWD, mode: 'deny', env: {}, rulesInline: lightRules(declared), ...lightFs() });
  assert.deepEqual(inner.classes, ['push-light']);
  const dashC = await gateDecision('git -C /work/app push', { cwd: '/elsewhere', mode: 'deny', env: {}, rulesInline: lightRules(declared), ...lightFs() });
  assert.deepEqual(dashC.classes, ['push-light']);
});

test('push-light: the key may use backslashes, a trailing slash, and on Windows any case', async () => {
  const k = slashOf('/work/app');
  assert.deepEqual((await pushDec(lightFs(), lightRules({ [k.replace(/\//g, '\\') + '\\']: 'push-light' }))).classes, ['push-light']);
  assert.deepEqual((await pushDec(lightFs(), lightRules({ [k + '/']: 'push-light' }))).classes, ['push-light']);
  const push = { repo: 'C:/Work/App', base: 'C:/Work/App', hookFile: 'C:/Work/App/.git/hooks/pre-push', hookOverridden: false };
  const fs = fakeFs({ 'C:/Work/App/.git/hooks/pre-push': LIGHT_HOOK });
  const rules = lightRules({ 'c:\\work\\app\\': 'push-light' });
  assert.equal(declaredPushClass(rules, push, { ...fs, platform: 'win32' }).class, 'push-light');
  assert.equal(declaredPushClass(rules, push, { ...fs, platform: 'linux' }).class, 'push-gate');
});

test('push-light: a veto keeps push-gate and the text names the word and the file', async () => {
  const fs = lightFs(LIGHT_HOOK, { '/work/app/scripts/check.mjs': 'import "playwright";\n' });
  const d = await pushDec(fs, lightRules(declared));
  assert.deepEqual(d.classes, ['push-gate']);
  assert.match(d.text, /playwright in scripts\/check\.mjs/);
  const r = await gateDecision('git push', { cwd: CWD, mode: 'rewrite', env: {}, rulesInline: lightRules(declared), ...fs });
  assert.equal(r.action, 'rewrite');
  assert.deepEqual(r.classes, ['push-gate']);
  assert.match(r.text, /playwright in scripts\/check\.mjs/);
  assert.ok(r.text.length <= REWRITE_NOTE_MAX);
});

test('push-light: the shipped rules declare no repository and size push-light small, with no slot', () => {
  const j = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'resource-rules.json'), 'utf8'));
  assert.deepEqual(j.pushGate.repos, {});
  const c = j.classes.find((x) => x.id === 'push-light');
  assert.equal(c.box, 2);
  assert.equal(c.resources, undefined);
});

test('push-light: stays push-gate when the gate cannot tell', async () => {
  const gate = async (fs, repos, rulesExtra) => (await pushDec(fs, lightRules(repos, rulesExtra))).classes;
  const key = slashOf('/work/app');
  // no entry, or an entry for another repository
  assert.deepEqual(await gate(lightFs(), {}), ['push-gate']);
  assert.deepEqual(await gate(lightFs(), { [slashOf('/other')]: 'push-light' }), ['push-gate']);
  // a bad entry
  for (const bad of ['no-such-class', '', null, 7, ['push-light'], { id: 'push-light' }]) assert.deepEqual(await gate(lightFs(), { [key]: bad }), ['push-gate'], JSON.stringify(bad));
  const noBox = { ...lightRules(declared), classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light' }] };
  assert.deepEqual((await pushDec(lightFs(), noBox)).classes, ['push-gate']);
  // the entry is ignored when the hook names E2E tooling, directly or through scripts
  assert.deepEqual(await gate(lightFs('#!/bin/sh\nnpx playwright test\n'), declared), ['push-gate']);
  const viaCi = lightFs('#!/bin/sh\nnpm run ci\n', { '/work/app/package.json': JSON.stringify({ scripts: { ci: 'node scripts/ci.mjs' } }), '/work/app/scripts/ci.mjs': 'run("npm run test:e2e")\n' });
  assert.deepEqual(await gate(viaCi, declared), ['push-gate']);
  const nested = lightFs('#!/bin/sh\nnpm run a\n', { '/work/app/package.json': JSON.stringify({ scripts: { a: 'npm run b', b: 'start-emulator --avd x' } }) });
  assert.deepEqual(await gate(nested, declared), ['push-gate']);
  const post = lightFs('#!/bin/sh\nnpm run lint\n', { '/work/app/package.json': JSON.stringify({ scripts: { lint: 'eslint .', postlint: 'npx playwright test' } }) });
  assert.deepEqual(await gate(post, declared), ['push-gate']);
  // a push next to another heavy command in bash -c keeps push-gate
  const both = await gateDecision("bash -c 'git push && npx playwright test'", { cwd: CWD, mode: 'deny', env: {}, rulesInline: { ...lightRules(declared), classes: [...lightRules(declared).classes, { id: 'e2e-spec', box: 5 }] }, ...lightFs() });
  assert.ok(both.classes.includes('push-gate'), both.classes.join(','));
  assert.ok(!both.classes.includes('push-light'), both.classes.join(','));
  // -c core.hooksPath names a different hook from the declared one
  const other = lightFs(LIGHT_HOOK, { '/work/app/other/pre-push': LIGHT_HOOK });
  const hp = await gateDecision('git -c core.hooksPath=other push', { cwd: CWD, mode: 'deny', env: {}, rulesInline: lightRules(declared), ...other });
  assert.deepEqual(hp.classes, ['push-gate']);
  // the hook cannot be read, a limit is hit, a read fails part-way
  const unreadable = { exists: lightFs().exists, read: () => { throw new Error('EACCES'); } };
  assert.deepEqual(await gate(unreadable, declared), ['push-gate']);
  const big = lightFs(LIGHT_HOOK, { '/work/app/scripts/check.mjs': 'x'.repeat(300 * 1024) });
  assert.deepEqual(await gate(big, declared), ['push-gate']);
  const many = lightFs(Array.from({ length: 40 }, (_, i) => `node scripts/s${i}.mjs`).join('\n'), Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/work/app/scripts/s${i}.mjs`, '1'])));
  assert.deepEqual(await gate(many, declared), ['push-gate']);
  const base = lightFs(LIGHT_HOOK);
  const flaky = { exists: base.exists, read: (f) => { if (/check\.mjs$/.test(String(f))) throw new Error('EIO'); return base.read(f); } };
  assert.deepEqual(await gate(flaky, declared), ['push-gate']);
});

test('push-light: an evidence word in a comment is no veto, a path built at run time is none either', async () => {
  const commented = lightFs('#!/bin/sh\n# no playwright here\nnode scripts/check.mjs\n', { '/work/app/scripts/check.mjs': '// e2e lives elsewhere\n/* playwright */\nconsole.log(1);\n' });
  assert.deepEqual((await pushDec(commented, lightRules(declared))).classes, ['push-light']);
  const runtime = lightFs('#!/bin/sh\nnode "$ROOT/scripts/run.mjs"\n');
  assert.deepEqual((await pushDec(runtime, lightRules(declared))).classes, ['push-light']);
});

test('push-light: light and self-leasing hooks, ci-local and trustSelfLeasingHooks false keep their results with an entry', async () => {
  const entry = lightRules(declared);
  assert.equal((await pushDec(lightFs('#!/bin/sh\necho hi\n'), entry)).action, 'none');
  const selfLeasing = await pushDec(lightFs(SELF_LEASING_HOOK), entry);
  assert.equal(selfLeasing.action, 'none');
  assert.match(selfLeasing.note, /leases its own steps/);
  assert.deepEqual((await pushDec(lightFs(SELF_LEASING_HOOK), lightRules(declared, { trustSelfLeasingHooks: false }))).classes, ['push-gate']);
  const ci = await pushDec(lightFs(LIGHT_HOOK, { '/work/app/scripts/ci-local.mjs': '' }), entry);
  assert.deepEqual(ci.classes ?? [], []);
});
