// scripts/cloud-test.mjs: wait (temp bare-origin fixture, result commits on the tested branch itself), body, register and lookup (temp state dir).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { realTmpdir, PLUGIN_ROOT } from './helpers.mjs';

const SCRIPT = join(PLUGIN_ROOT, 'scripts', 'cloud-test.mjs');
const SHA = 'a'.repeat(40);
const BRANCH = 'feat/x';
const SUITE = 'client-vitest';
const FILE = '.cloud-test/feat_x--client-vitest.json';

const tmp = (p) => mkdtempSync(join(realTmpdir(), p));
const cli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, CLOUD_TEST_MIN_INTERVAL_S: '0', ...env } });
const git = (dir, ...a) => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

// A bare origin whose feat/x branch the waiter watches, a clone (the waiter's repo) and a helper that commits a result
// file onto feat/x the way the cloud runner does (on top of the branch's current tip, normal push).
function fixture() {
  const root = tmp('ct-wait-');
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  const pub = join(root, 'pub');
  spawnSync('git', ['init', '-q', '--bare', origin], { windowsHide: true });
  spawnSync('git', ['init', '-q', clone], { windowsHide: true });
  git(clone, 'remote', 'add', 'origin', origin);
  writeFileSync(join(clone, 'a.txt'), 'a');
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'init');
  git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/feat/x');
  spawnSync('git', ['clone', '-q', '-b', 'feat/x', origin, pub], { windowsHide: true });
  const publish = (result, file = FILE) => {
    mkdirSync(join(pub, '.cloud-test'), { recursive: true });
    writeFileSync(join(pub, file), JSON.stringify(result));
    git(pub, 'add', '.');
    git(pub, 'commit', '-q', '-m', 'cloud test: result');
    git(pub, 'push', '-q', 'origin', 'feat/x');
  };
  return { root, clone, publish };
}
const okResult = (over = {}) => ({ runId: 'r', branch: BRANCH, suite: SUITE, sha: SHA, checkoutExit: 0, installExit: 0, exitCode: 0, startedAt: new Date().toISOString(), ...over });
// Timing. A wait spawns git (ls-remote, fetch, show), and each call is bounded by what is left of --timeout-min. The old
// 3 s window (0.05 min) was shorter than one loaded-box git startup (the full-suite run that flaked measured 8 s for
// this file's first test and a git fetch ETIMEDOUT), so a wait that should have found its result timed out (2) instead.
//   FOUND: the result is there; the wait ends at the first poll that sees it, so a generous window costs nothing.
//   ONE_POLL: the result must NOT be accepted; an interval longer than the window makes the wait stop after exactly one
//   complete poll (it exits when now + interval passes the deadline), with a 30 s git budget instead of a 3 s one.
const FOUND = ['--interval-s', '1', '--timeout-min', '1'];
const ONE_POLL = ['--interval-s', '60', '--timeout-min', '0.5'];
const wait = (f, args = [BRANCH, SHA], mode = FOUND) => cli(['wait', f.clone, ...args, '--suite', SUITE, ...mode]);
const waitNone = (f, args = [BRANCH, SHA]) => wait(f, args, ONE_POLL);

test('wait: fresh passing result exits 0', () => {
  const f = fixture();
  f.publish(okResult());
  const r = wait(f);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /found feat_x--client-vitest/);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: failing result exits 1', () => {
  const f = fixture();
  f.publish(okResult({ exitCode: 1 }));
  assert.equal(wait(f).status, 1);
  const g = fixture();
  g.publish(okResult({ installExit: 1 }));
  assert.equal(wait(g).status, 1);
  rmSync(f.root, { recursive: true, force: true });
  rmSync(g.root, { recursive: true, force: true });
});

test('wait: stale result times out (2) unless --any (0)', () => {
  const f = fixture();
  f.publish(okResult({ startedAt: new Date(Date.now() - 3600e3).toISOString() }));
  assert.equal(waitNone(f).status, 2);
  const any = wait(f, [BRANCH, SHA, '--any']);
  assert.equal(any.status, 0, any.stdout + any.stderr);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: no result file, another suite, or a result for an older sha is ignored (2); a later result for the sha wins', () => {
  const f = fixture();
  assert.equal(waitNone(f).status, 2);
  f.publish(okResult(), '.cloud-test/feat_x--other.json');
  assert.equal(waitNone(f).status, 2);
  f.publish(okResult({ sha: 'b'.repeat(40) }));
  assert.equal(waitNone(f).status, 2);
  assert.equal(waitNone(f, [BRANCH, SHA, '--any']).status, 2, '--any still needs the sha');
  f.publish(okResult());
  const ok = wait(f);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /merge it into feat[/]x before its next push/);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: bad sha, bad branch and wrong arg count exit 3', () => {
  const f = fixture();
  assert.equal(cli(['wait', f.clone, BRANCH, 'abc']).status, 3);
  assert.equal(cli(['wait', f.clone, BRANCH, 'A'.repeat(40)]).status, 3);
  assert.equal(cli(['wait', f.clone, 'bad branch', SHA]).status, 3);
  assert.equal(cli(['wait', f.clone, BRANCH]).status, 3);
  assert.equal(cli(['wait', f.clone, BRANCH, SHA]).status, 3, '--suite is required');
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: leaves local refs, FETCH_HEAD and the work tree untouched', () => {
  const f = fixture();
  f.publish(okResult());
  const snap = () => ({
    refs: git(f.clone, 'for-each-ref'),
    status: git(f.clone, 'status', '--porcelain'),
    fh: existsSync(join(f.clone, '.git', 'FETCH_HEAD')) ? readFileSync(join(f.clone, '.git', 'FETCH_HEAD'), 'utf8') : null,
  });
  const before = snap();
  assert.equal(wait(f).status, 0);
  assert.deepEqual(snap(), before);
  rmSync(f.root, { recursive: true, force: true });
});

// ---- body ----
const bodyArgs = ['body', '--repo', 'git@github.com:Some-Owner/some-repo.git', '--env', 'env_TESTENV01', '--suite', 'unit', '--install', 'npm ci', '--test', 'npm test'];

test('body: output parses, fields and placeholders are filled', () => {
  const r = cli(bodyArgs);
  assert.equal(r.status, 0, r.stderr);
  const b = JSON.parse(r.stdout);
  assert.equal(b.name, 'Cloud test runner: Some-Owner/some-repo unit');
  assert.equal(b.run_once_at, '2030-01-02T12:00:00Z');
  assert.equal(b.enabled, true);
  assert.equal(b.clear_mcp_connections, true);
  const ccr = b.job_config.ccr;
  assert.equal(ccr.environment_id, 'env_TESTENV01');
  assert.equal(ccr.session_context.model, 'haiku');
  assert.deepEqual(ccr.session_context.sources, [{ git_repository: { url: 'https://github.com/Some-Owner/some-repo' } }]);
  assert.deepEqual(ccr.session_context.allowed_tools, ['Bash', 'Read']);
  const d = ccr.events[0].data;
  assert.match(d.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(d.session_id, '');
  assert.equal(d.type, 'user');
  assert.equal(d.parent_tool_use_id, null);
  assert.equal(d.message.role, 'user');
  const p = d.message.content;
  assert.match(p, /^SUITE='unit'$/m);
  assert.match(p, /^INSTALL='npm ci'$/m);
  assert.match(p, /^TEST='npm test'$/m);
  assert.ok(!/__[A-Z]+__/.test(p), 'no placeholder left');
  assert.notEqual(JSON.parse(cli(bodyArgs).stdout).job_config.ccr.events[0].data.uuid, d.uuid, 'fresh uuid each time');
});

test('body: --name and --model override; https and owner/repo forms normalize', () => {
  const r = cli(['body', '--repo', 'o/r', '--env', 'e1', '--suite', 's', '--install', 'i', '--test', 't', '--model', 'sonnet', '--name', 'My runner']);
  const b = JSON.parse(r.stdout);
  assert.equal(b.name, 'My runner');
  assert.equal(b.job_config.ccr.session_context.model, 'sonnet');
  const h = JSON.parse(cli(['body', '--repo', 'https://github.com/o/r.git', '--env', 'e1', '--suite', 's', '--install', 'i', '--test', 't']).stdout);
  assert.equal(h.job_config.ccr.session_context.sources[0].git_repository.url, 'https://github.com/o/r');
});

const sub = (flag, val) => { const a = [...bodyArgs]; a[a.indexOf(flag) + 1] = val; return a; };

test('body: refuses a newline and missing options (exit 3); a bad suite name too', () => {
  for (const flag of ['--install', '--test', '--suite']) assert.equal(cli(sub(flag, 'a\nb')).status, 3, `${flag} newline`);
  assert.equal(cli(sub('--suite', "a'b")).status, 3, 'suite with a quote');
  assert.equal(cli(bodyArgs.slice(0, -2)).status, 3);
});

test('body: $, backticks, single quotes and __ in values are carried safely, in one substitution pass', () => {
  const test = "jest __tests__ $HOME `id` 'x' __SUITE__ $(rm -rf /) \\n";
  const install = "pip install 'a b' && echo __INSTALL__ $1 $&";
  const r = cli(sub('--test', test).map((x) => (x === 'npm ci' ? install : x)));
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(r.stdout).job_config.ccr.events[0].data.message.content;
  const esc = (v) => v.replaceAll("'", "'\\''");
  assert.ok(p.includes(`\nTEST='${esc(test)}'\n`), 'test value present, quotes escaped');
  assert.ok(p.includes(`\nINSTALL='${esc(install)}'\n`), 'install value present, quotes escaped');
  assert.match(p, /^SUITE='unit'$/m, 'a __SUITE__ inside another value does not change SUITE');
  assert.equal((p.match(/__SUITE__/g) || []).length, 1, 'only the literal one that came from the value remains');
});

test('wait: a non-registerable suite name exits 3', () => {
  const f = fixture();
  assert.equal(cli(['wait', f.clone, BRANCH, SHA, '--suite', 'client vitest']).status, 3);
  assert.equal(cli(['wait', f.clone, BRANCH, SHA, '--suite', 'café']).status, 3);
  rmSync(f.root, { recursive: true, force: true });
});

// A upload-pack wrapper on the clone's origin: invocation N (1 = ls-remote, 2 = the fetch of that poll, ...) fails when
// FAIL_ON lists N or is "all"; otherwise it runs the real git upload-pack.
function wrapUploadPack(f) {
  const wrap = join(f.root, 'wrap-upload-pack.mjs');
  writeFileSync(wrap, `import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const counter = ${JSON.stringify(join(f.root, 'count.txt').replace(/\\/g, '/'))};
const n = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
writeFileSync(counter, String(n));
const fail = process.env.FAIL_ON || '';
if (fail === 'all' || fail.split(',').includes(String(n))) { console.error('wrapper: simulated failure ' + n); process.exit(1); }
process.exit(spawnSync('git', ['upload-pack', process.argv[2]], { stdio: 'inherit', windowsHide: true }).status ?? 1);
`);
  git(f.clone, 'config', 'remote.origin.uploadpack', `"${process.execPath.replace(/\\/g, '/')}" "${wrap.replace(/\\/g, '/')}"`);
}

test('wait: a transient fetch failure on the result commit is retried, not skipped (exit 0, one stderr line)', () => {
  const f = fixture();
  f.publish(okResult());
  wrapUploadPack(f);
  const r = cli(['wait', f.clone, BRANCH, SHA, '--suite', SUITE, ...FOUND], { FAIL_ON: '2' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr.trim().split('\n').filter((l) => /git fetch origin failed/.test(l)).length, 1, r.stderr);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: a failing ls-remote says so on stderr once and ends in a timeout (2)', () => {
  const f = fixture();
  f.publish(okResult());
  wrapUploadPack(f);
  const r = cli(['wait', f.clone, BRANCH, SHA, '--suite', SUITE, ...ONE_POLL], { FAIL_ON: 'all' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.stderr.trim().split('\n').filter((l) => /git ls-remote origin failed/.test(l)).length, 1, r.stderr);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: a branch that does not exist yet keeps polling to a timeout (2) with no failure line', () => {
  const f = fixture();
  const r = cli(['wait', f.clone, 'no/such-branch', SHA, '--suite', SUITE, ...ONE_POLL]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /failed/);
  rmSync(f.root, { recursive: true, force: true });
});

test('wait: the result is found when the tip has moved past the result commit', () => {
  const f = fixture();
  f.publish(okResult());
  writeFileSync(join(f.root, 'pub', 'later.txt'), 'x');
  git(join(f.root, 'pub'), 'add', '.');
  git(join(f.root, 'pub'), 'commit', '-q', '-m', 'worker commit after the result');
  git(join(f.root, 'pub'), 'push', '-q', 'origin', 'feat/x');
  const r = wait(f);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  rmSync(f.root, { recursive: true, force: true });
});

// ---- register / lookup ----
const withState = (fn) => {
  const dir = tmp('ct-state-');
  try { fn({ AGENT_COMPANION_STATE_DIR: dir }, join(dir, 'config', 'cloud-test-runners.json'), dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('register and lookup round trip, same account replaces, second account appends', () => {
  withState((env, file) => {
    const reg = (trig, acct, suite = 'unit') => cli(['register', '--repo', 'https://github.com/Own/rep.git', '--suite', suite, '--trigger', trig, '--account', acct], env);
    assert.equal(reg('trig_AAA111', 'acct-one').status, 0);
    assert.equal(reg('trig_BBB222', 'acct-two').status, 0);
    assert.equal(reg('trig_CCC333', 'acct-one').status, 0);
    assert.equal(reg('trig_DDD444', 'acct-one', 'e2e').status, 0);
    const j = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(j.repos['Own/rep'].suites.unit.triggers, [{ account: 'acct-one', id: 'trig_CCC333' }, { account: 'acct-two', id: 'trig_BBB222' }]);
    const l = cli(['lookup', 'Own/rep', '--suite', 'unit', '--json'], env);
    assert.equal(l.status, 0);
    assert.deepEqual(JSON.parse(l.stdout).suites.unit.map((t) => t.id), ['trig_CCC333', 'trig_BBB222']);
    const all = cli(['lookup', 'Own/rep'], env);
    assert.equal(all.status, 0);
    assert.match(all.stdout, /unit trig_BBB222 account=acct-two/);
    assert.match(all.stdout, /e2e trig_DDD444/);
    assert.equal(cli(['lookup', 'Own/rep', '--suite', 'nope'], env).status, 4);
    assert.equal(cli(['lookup', 'Own/other'], env).status, 4);
  });
});

test('register keeps unknown fields and refuses (without overwriting) a corrupt file', () => {
  withState((env, file) => {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ note: 'keep', repos: { 'o/r': { extra: 1, suites: { s: { keep: true, triggers: [] } } } } }));
    const args = ['register', '--repo', 'o/r', '--suite', 's', '--trigger', 'trig_X1', '--account', 'a1'];
    assert.equal(cli(args, env).status, 0);
    const j = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(j.note, 'keep');
    assert.equal(j.repos['o/r'].extra, 1);
    assert.equal(j.repos['o/r'].suites.s.keep, true);
    writeFileSync(file, '{not json');
    const r = cli(args, env);
    assert.equal(r.status, 3);
    assert.equal(readFileSync(file, 'utf8'), '{not json');
    assert.equal(cli(['lookup', 'o/r'], env).status, 3);
  });
});

test('register refuses bad trigger ids and bad repos (exit 3)', () => {
  withState((env) => {
    assert.equal(cli(['register', '--repo', 'o/r', '--suite', 's', '--trigger', 'bad', '--account', 'a'], env).status, 3);
    assert.equal(cli(['register', '--repo', 'nonsense', '--suite', 's', '--trigger', 'trig_1', '--account', 'a'], env).status, 3);
  });
});

test('register and lookup match repo slugs case-insensitively (one key, whatever the case)', () => {
  withState((env, file) => {
    assert.equal(cli(['register', '--repo', 'Own/Rep', '--suite', 's', '--trigger', 'trig_A1', '--account', 'a'], env).status, 0);
    for (const q of ['own/rep', 'OWN/REP', 'https://github.com/own/rep.git']) {
      const l = cli(['lookup', q], env);
      assert.equal(l.status, 0, `${q}: ${l.stdout}${l.stderr}`);
      assert.match(l.stdout, /trig_A1/);
    }
    assert.equal(cli(['register', '--repo', 'own/rep', '--suite', 's', '--trigger', 'trig_B2', '--account', 'b'], env).status, 0);
    const reg = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(reg.repos), ['Own/Rep'], 'merged into the existing key');
    assert.equal(reg.repos['Own/Rep'].suites.s.triggers.length, 2);
  });
});

test('lookup reads owner/repo from the origin remote, https and ssh forms', () => {
  withState((env) => {
    assert.equal(cli(['register', '--repo', 'o/r', '--suite', 's', '--trigger', 'trig_Z9', '--account', 'a'], env).status, 0);
    for (const url of ['https://github.com/o/r.git', 'https://github.com/o/r', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r.git']) {
      const d = tmp('ct-remote-');
      spawnSync('git', ['init', '-q', d], { windowsHide: true });
      git(d, 'remote', 'add', 'origin', url);
      const l = cli(['lookup', d], env);
      assert.equal(l.status, 0, `${url}: ${l.stdout}${l.stderr}`);
      assert.match(l.stdout, /trig_Z9/);
      rmSync(d, { recursive: true, force: true });
    }
  });
});
