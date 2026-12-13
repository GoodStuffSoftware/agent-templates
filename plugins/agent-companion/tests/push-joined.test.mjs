// Joined pushes: `git add . && git commit -m x && git push` wraps only the push, as a light-class guess, and the queue decides with
// pushDecision before it queues and again right before the push starts. Real temporary repositories, a local bare remote and real
// pushes; the lease is a fake (nothing touches the live queue state or the real ~/.claude).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cli, bashFor, pushStillLight } from '../scripts/resource-queue.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { queueFreeEnv } from './helpers.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const QUEUE_URL = new URL('../scripts/resource-queue.mjs', import.meta.url).href;
const HOOK = '#!/bin/sh\nnpm run check\n';
const CHECK = 'console.log("lint and unit checks");\n';
const FILES = ['.githooks/pre-push', 'scripts/check.mjs'];
// The environment a leased run hands its children (re-entry token, box and worker counts) must not reach the queue code these tests start:
// with the token set, the queue sees the lease as already held and never asks for its own.
const cleanEnv = () => { const e = queueFreeEnv(); delete e.AC_TEST_WORKERS; delete e.CI_LOCAL_LOCK; return e; };
const bash = bashFor(cleanEnv());

const run = (cwd, cmd, args) => spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
const git = (cwd, ...args) => {
  const r = run(cwd, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args]);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

/** A repository with an approved pre-push hook and a bare remote, plus a stub launcher that records the class each run was granted. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'push-joined-'));
  const repo = join(root, 'app');
  const remote = join(root, 'remote.git');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'init', '-q', repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(repo, '.githooks', 'pre-push'), HOOK);
  writeFileSync(join(repo, 'scripts', 'check.mjs'), CHECK);
  writeFileSync(join(repo, 'package.json'), '{"name":"x","private":true,"scripts":{"check":"node scripts/check.mjs"}}\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'config', 'core.hooksPath', '.githooks');
  git(repo, 'remote', 'add', 'origin', remote);
  const home = join(root, 'home');
  mkdirSync(join(home, 'agent-companion', 'bin'), { recursive: true });
  const rulesFile = join(home, 'resource-rules.json');
  const log = join(root, 'grants.log');
  const s = { root, repo, remote, home, rulesFile, log, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: home } };
  const out = []; const err = [];
  const code = await cli(['push-light', repo, ...FILES], { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: root });
  assert.equal(code, 0, err.join('\n'));
  // The stub launcher the gate's wrapped command starts: the real `run` code, with a fake lease that writes the granted class to a log.
  writeFileSync(join(home, 'agent-companion', 'bin', 'resource-queue.mjs'), [
    `import { appendFileSync, readFileSync } from 'node:fs';`,
    `import { cli } from ${JSON.stringify(QUEUE_URL)};`,
    `const rules = JSON.parse(process.env.JP_RULES);`,
    `const lease = { id: 'ab'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() { appendFileSync(process.env.JP_LOG, 'release\\n'); }, checkCleared: () => false };`,
    `const acquire = async (a) => { appendFileSync(process.env.JP_LOG, 'grant ' + a.cls + '\\n'); return { ...lease, units: a.box }; };`,
    `process.exitCode = await cli(process.argv.slice(2), { env: { ...process.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules, acquire, leaseTmp: { on: false }, startHelper: () => null });`,
  ].join('\n'));
  return s;
}
const cleanup = (s) => rmSync(s.root, { recursive: true, force: true });
const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }, { id: 'vitest-full', box: 4 }], claudeHome: s.home, ...user };
};
const gate = (s, command, { cwd = s.repo, mode = 'rewrite', shell = 'bash', rules = rulesOf(s) } = {}) => gateDecision(command, { cwd, mode, env: s.env, rulesInline: rules, shell });
const grants = (s) => (existsSync(s.log) ? readFileSync(s.log, 'utf8').split('\n').filter(Boolean) : []);
const remoteHas = (s, branch = 'main') => run(s.remote, 'git', ['rev-parse', '--verify', '-q', branch]).status === 0;

/** The gate's rewrite of `command`, run for real in bash from `cwd` with the stub launcher. */
async function runLine(s, command, { cwd = s.repo, env = {} } = {}) {
  const d = await gate(s, command, { cwd });
  assert.equal(d.action, 'rewrite', d.text);
  assert.ok(d.command.includes('--check-push'), `the line was not wrapped as a checked push: ${d.command}`);
  // A checked push calls the queue script beside the hook; the test swaps in the stub launcher (real `run` code, fake lease).
  const own = slash(fileURLToPath(new URL('../scripts/resource-queue.mjs', import.meta.url)));
  const stub = slash(join(s.home, 'agent-companion', 'bin', 'resource-queue.mjs'));
  assert.ok(d.command.includes(own), d.command);
  const r = spawnSync(bash, ['-c', d.command.split(own).join(stub)], { cwd, encoding: 'utf8', windowsHide: true, env: { ...cleanEnv(), ...s.env, JP_LOG: s.log, JP_RULES: JSON.stringify(rulesOf(s)), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', ...env } });
  return { d, r };
}

test('steps before the push: only the push is wrapped, as a checked push-light guess; the steps stay as written', async () => {
  const s = await setup();
  try {
    const d = await gate(s, 'git add . && git commit -m x && git push -u origin main');
    assert.deepEqual(d.classes, ['push-light'], d.text);
    assert.ok(d.command.startsWith('git add . && git commit -m x && node '), d.command);
    assert.match(d.command, /run --class push-light --label push-light --shell bash --check-push -- 'git push -u origin main'$/);
  } finally { cleanup(s); }
});

test('steps after, steps on both sides, a pipe after the push and || after it keep their operators outside', async () => {
  const s = await setup();
  try {
    const after = await gate(s, 'git push origin main && echo done');
    assert.match(after.command, /^node .* -- 'git push origin main' && echo done$/);
    const both = await gate(s, 'git add -A; git commit -qm x\ngit push origin main || echo failed; echo end');
    assert.deepEqual(both.classes, ['push-light'], both.text);
    assert.match(both.command, /^git add -A; git commit -qm x\nnode .* -- 'git push origin main' \|\| echo failed; echo end$/);
    const piped = await gate(s, 'git add . && git push origin main 2>&1 | tail -3');
    assert.match(piped.command, /^git add \. && node .* -- 'git push origin main 2>&1' \| tail -3$/);
  } finally { cleanup(s); }
});

test('lines the gate does not understand as a flat list keep the full class and the whole-line wrap', async () => {
  const s = await setup();
  try {
    const whole = (d) => { assert.deepEqual(d.classes, ['push-gate'], d.text); assert.ok(!d.command || !d.command.includes('--check-push'), d.command); };
    for (const line of [
      'git add . && git push origin main && git -c core.hooksPath=x push origin HEAD:other', // a second push the gate does not read
      'git add . && git push origin main &', // background
      '(git add . && git push origin main)', // group
      'for i in 1; do git push origin main; done', // loop
      'time git push origin main',
      '! git push origin main',
      'echo x | git push origin main', // a pipe into the push
      'git add . && git push origin $BRANCH', // a variable
      'alias git=true; git push origin main',
      'eval "git() { :; }"; git push origin main',
      'git add . && git push origin main |& tail -1',
      'git add . && git push origin main | cat > scripts/check.mjs', // the pipe runs while the hook does
    ]) { try { whole(await gate(s, line)); } catch (e) { throw e; } }
    // another heavy step in the line
    const heavy = await gate(s, 'npx vitest run && git push origin main');
    assert.ok(!heavy.command.includes('--check-push'), heavy.command);
  } finally { cleanup(s); }
});

test('no approval entry for the repository: joined lines are left as they are', async () => {
  const s = await setup();
  try {
    const rules = rulesOf(s); delete rules.pushGate;
    const d = await gate(s, 'git add . && git push origin main', { rules });
    assert.deepEqual(d.classes, ['push-gate']);
    assert.ok(!d.command.includes('--check-push'));
    const ps = await gate(s, 'git add .; git push origin main', { shell: 'powershell' });
    assert.ok(!ps.command || !ps.command.includes('--check-push'));
  } finally { cleanup(s); }
});

test('a single push the gate makes light gets the same check', async () => {
  const s = await setup();
  try {
    const d = await gate(s, 'git push origin main');
    assert.deepEqual(d.classes, ['push-light']);
    assert.match(d.command, /--shell bash --check-push -- 'git push origin main'$/);
  } finally { cleanup(s); }
});

test('real line, everything approved: the push gets the light class, reaches the remote, and the steps around it behave', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repo, 'a.txt'), 'a\n');
    const { r } = await runLine(s, 'X=1; git add . && git commit -qm a && git push -q origin main && echo "after $X"');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /after 1/);
    assert.equal(grants(s)[0], 'grant push-light');
    assert.ok(remoteHas(s));
  } finally { cleanup(s); }
});

test('a failed earlier step: the push does not run and the queue is never asked', async () => {
  const s = await setup();
  try {
    const { r } = await runLine(s, 'false && git push -q origin main; echo "code $?"');
    assert.match(r.stdout, /code 1/);
    assert.deepEqual(grants(s), []);
    assert.equal(remoteHas(s), false);
  } finally { cleanup(s); }
});

test('a failing push keeps its exit code, || after it runs, and a pipe after it still gets the output', async () => {
  const s = await setup();
  try {
    const a = await runLine(s, 'git add . && git push -q nowhere main || echo "failed $?"');
    assert.match(a.r.stdout, /failed 128/);
    const b = await runLine(s, 'git push origin main 2>&1 | tail -1; echo "piped"');
    assert.match(b.r.stdout, /piped/);
    assert.ok(remoteHas(s));
  } finally { cleanup(s); }
});

// An earlier step changes what the push would run or where git looks: the queue's own check says no, and the push takes the full class.
const EDITS = {
  'edits the hook': (s) => 'echo "# more" >> .githooks/pre-push',
  'edits an approved script': (s) => 'echo "// more" >> scripts/check.mjs',
  'sets core.hooksPath': (s) => 'mkdir -p other && cp .githooks/pre-push other/pre-push && git config core.hooksPath other',
  'sets core.worktree': (s) => `mkdir -p ../elsewhere && git config core.worktree ${slash(join(s.root, 'elsewhere'))}`,
  'exports GIT_WORK_TREE': (s) => `export GIT_WORK_TREE=${slash(s.repo)}`,
  'exports GIT_DIR': (s) => `export GIT_DIR=${slash(join(s.repo, '.git'))}`,
};
for (const [name, step] of Object.entries(EDITS)) {
  test(`an earlier step that ${name}: the push is not run on the light class`, async () => {
    const s = await setup();
    try {
      const { r } = await runLine(s, `${step(s)} && git push -q origin main`);
      assert.deepEqual(grants(s).filter((g) => g.startsWith('grant')), ['grant push-gate'], `${r.stderr}\n${grants(s).join(',')}`);
      assert.match(r.stderr, /not light/);
    } finally { cleanup(s); }
  });
}

test('the approval changes while the push waits in the queue: the light lease is released and the push is queued again as push-gate', async () => {
  const s = await setup();
  try {
    const seen = [];
    let n = 0;
    const lease = (cls) => ({ id: 'cd'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() { seen.push(`release ${cls}`); }, checkCleared: () => false });
    const io = {
      env: { ...cleanEnv(), ...s.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules: rulesOf(s), leaseTmp: { on: false }, startHelper: () => null, cwd: s.repo, err: (l) => seen.push(`err ${l}`), out: () => {},
      acquire: async (a) => {
        seen.push(`grant ${a.cls}`);
        n += 1;
        if (n === 1) appendFileSync(join(s.repo, '.githooks', 'pre-push'), '# changed while waiting\n'); // the approval stops matching during the wait
        return lease(a.cls);
      },
      spawn: () => { seen.push('spawn'); const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; },
    };
    const code = await cli(['run', '--class', 'push-light', '--shell', 'bash', '--check-push', '--', 'git push origin main'], io);
    assert.equal(code, 0);
    assert.deepEqual(seen.filter((x) => !x.startsWith('err')), ['grant push-light', 'release push-light', 'grant push-gate', 'spawn', 'release push-gate']);
  } finally { cleanup(s); }
});

test('the approval entry is removed from the rules file while the push waits: files unchanged, the push is queued again as push-gate', async () => {
  const s = await setup();
  try {
    const seen = [];
    let n = 0;
    const lease = (cls) => ({ id: 'cd'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() { seen.push(`release ${cls}`); }, checkCleared: () => false });
    const io = {
      env: { ...cleanEnv(), ...s.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules: rulesOf(s), leaseTmp: { on: false }, startHelper: () => null, cwd: s.repo, err: () => {}, out: () => {},
      acquire: async (a) => {
        seen.push(`grant ${a.cls}`);
        n += 1;
        if (n === 1) writeFileSync(s.rulesFile, '{}\n'); // the approval is withdrawn during the wait; the hook and script files stay as they are
        return lease(a.cls);
      },
      spawn: () => { seen.push('spawn'); const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; },
    };
    assert.equal(await cli(['run', '--class', 'push-light', '--shell', 'bash', '--check-push', '--', 'git push origin main'], io), 0);
    assert.deepEqual(seen, ['grant push-light', 'release push-light', 'grant push-gate', 'spawn', 'release push-gate']);
  } finally { cleanup(s); }
});

test('rules that cannot be read after the grant: the push is queued again as push-gate', async () => {
  const s = await setup();
  try {
    const seen = [];
    const lease = (cls) => ({ id: 'cd'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: 0, release() { seen.push(`release ${cls}`); }, checkCleared: () => false });
    const io = {
      env: { ...cleanEnv(), ...s.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules: rulesOf(s), leaseTmp: { on: false }, startHelper: () => null, cwd: s.repo, err: () => {}, out: () => {},
      loadRules: () => { throw new Error('unreadable'); },
      acquire: async (a) => { seen.push(`grant ${a.cls}`); return lease(a.cls); },
      spawn: () => { seen.push('spawn'); const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; },
    };
    assert.equal(await cli(['run', '--class', 'push-light', '--shell', 'bash', '--check-push', '--', 'git push origin main'], io), 0);
    assert.deepEqual(seen, ['grant push-light', 'release push-light', 'grant push-gate', 'spawn', 'release push-gate']);
  } finally { cleanup(s); }
});

test('a checked push calls the queue script beside the hook, other wraps keep the stable launcher; both count as already queued', async () => {
  const s = await setup();
  try {
    const own = slash(new URL('../scripts/resource-queue.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const d = await gate(s, 'git add . && git push origin main');
    assert.ok(d.command.includes('--check-push') && !d.command.includes(slash(join(s.home, 'agent-companion'))), d.command);
    assert.ok(d.command.toLowerCase().includes(own.toLowerCase().split('/scripts/')[0]), d.command);
    const again = await gate(s, d.command);
    assert.equal(again.action, 'none');
    assert.equal(again.queued, true);
    const heavy = await gate(s, 'npx vitest run');
    assert.ok(heavy.command.includes(slash(join(s.home, 'agent-companion', 'bin', 'resource-queue.mjs'))), heavy.command);
  } finally { cleanup(s); }
});

test('not light before queueing: it queues as push-gate from the start, never taking a light lease', async () => {
  const s = await setup();
  try {
    appendFileSync(join(s.repo, '.githooks', 'pre-push'), '# changed\n');
    const seen = [];
    const io = {
      env: { ...cleanEnv(), ...s.env, RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, rules: rulesOf(s), leaseTmp: { on: false }, startHelper: () => null, cwd: s.repo, err: () => {}, out: () => {},
      acquire: async (a) => { seen.push(a.cls); return { id: 'ef'.repeat(6), dir: '', trackable: false, bound: false, off: false, units: a.box, release() {}, checkCleared: () => false }; },
      spawn: () => { const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; },
    };
    assert.equal(await cli(['run', '--class', 'push-light', '--shell', 'bash', '--check-push', '--', 'git push origin main'], io), 0);
    assert.deepEqual(seen, ['push-gate']);
  } finally { cleanup(s); }
});

test('the queue asks from the folder it really runs in: another repository (no approval entry) is not light', async () => {
  const s = await setup();
  try {
    git(s.root, 'clone', '-q', s.remote, join(s.root, 'second'));
    const base = { env: { ...cleanEnv(), ...s.env }, rules: rulesOf(s) };
    assert.equal(pushStillLight('git push origin main', { ...base, cwd: s.repo }), true);
    assert.equal(pushStillLight('git push origin main', { ...base, cwd: join(s.root, 'second') }), false);
    // a leading cd stays in the line; a cd after other steps keeps today's whole-line wrap
    const d = await gate(s, 'git add . && cd ../second && git push origin main');
    assert.deepEqual(d.classes, ['push-gate']);
  } finally { cleanup(s); }
});

test('cd words inside a plain git step (a commit message) are not a folder change; real folder changes stay heavy', async () => {
  const s = await setup();
  try {
    for (const w of ['cd', 'pushd', 'popd', 'chdir']) {
      for (const q of ["'", '"']) {
        const d = await gate(s, `git add . && git commit -m ${q}fix ${w} handling${q} && git push origin main`);
        assert.deepEqual(d.classes, ['push-light'], `${w} ${q}: ${d.command}`);
      }
    }
    for (const line of [
      'git add . && cd x && git push origin main && cd y',
      'git add . && "cd" x && git push origin main',
      'git add . && bash -c "cd x && git push origin main"',
      'git add . && eval "cd x" && git push origin main',
      'git add . && (cd x; git commit -m y) && git push origin main',
      'git add . && builtin cd x && git push origin main',
      'git add . && command cd x && git push origin main',
      'git add . && FOO=1 cd x && git push origin main',
      'git add . && git commit -m "$(cd x && echo m)" && git push origin main',
      'git add . && git commit -m "`cd x`" && git push origin main',
    ]) {
      const d = await gate(s, line);
      assert.deepEqual(d.classes, ['push-gate'], line);
    }
  } finally { cleanup(s); }
});

test('any error or doubt in the check means push-gate: a command the gate would not understand, a throwing decision', async () => {
  const s = await setup();
  try {
    const base = { env: { ...cleanEnv(), ...s.env }, cwd: s.repo, rules: rulesOf(s) };
    assert.equal(pushStillLight('git push origin main', base), true);
    assert.equal(pushStillLight('git push origin main; rm -rf x', base), false);
    assert.equal(pushStillLight('git push origin $B', base), false);
    assert.equal(pushStillLight('git push origin main', { ...base, decide: () => { throw new Error('boom'); } }), false);
    assert.equal(pushStillLight('git push origin main', { ...base, decide: () => null }), false);
  } finally { cleanup(s); }
});
