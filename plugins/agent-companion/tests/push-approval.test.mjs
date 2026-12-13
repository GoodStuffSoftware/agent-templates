// pushGate.repos: an approval names the files someone read and a fingerprint of each; a push is push-light only while they hold.
// Real temporary git repositories and a temporary rules file; nothing touches the real ~/.claude.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { cli } from '../scripts/resource-queue.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { approvedPushClass, fingerprint, lightPushDir } from '../hooks/lib/push-approval.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const HOOK = '#!/bin/sh\nnpm run check\n';
const PKG = (v = '1.0.0', check = 'node scripts/check.mjs') => `${JSON.stringify({ name: 'demo', version: v, scripts: { check } }, null, 2)}\n`;
const CHECK = 'console.log("lint and unit checks");\n';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
};

/** A temporary home with a rules file path and a git repository with a heavy pre-push hook. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'push-approval-'));
  const repo = join(root, 'app');
  mkdirSync(join(repo, '.githooks'), { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  git(root, 'init', '-q', repo);
  writeFileSync(join(repo, '.githooks', 'pre-push'), HOOK);
  git(repo, 'config', 'core.hooksPath', '.githooks'); // git runs only this folder
  writeFileSync(join(repo, 'package.json'), PKG());
  writeFileSync(join(repo, 'scripts', 'check.mjs'), CHECK);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const rulesFile = join(root, 'home', 'resource-rules.json');
  return { root, repo, rulesFile, env: { AC_RESOURCE_RULES: rulesFile, AGENT_COMPANION_HOME_OVERRIDE: join(root, 'home') } };
}
const cleanup = (s) => rmSync(s.root, { recursive: true, force: true });

async function run(s, ...args) {
  const out = []; const err = [];
  const code = await cli(args, { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: s.root });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const approve = (s, ...files) => run(s, 'push-light', s.repo, ...(files.length ? files : ['.githooks/pre-push', 'package.json', 'scripts/check.mjs']));

const rulesOf = (s) => {
  const user = existsSync(s.rulesFile) ? JSON.parse(readFileSync(s.rulesFile, 'utf8')) : {};
  return { classes: [{ id: 'push-gate', box: 8 }, { id: 'push-light', box: 2 }], claudeHome: join(s.root, 'home'), ...user };
};
const push = (s, cwd = s.repo, command = 'git push -u origin feat/x') => gateDecision(command, { cwd, mode: 'deny', env: s.env, rulesInline: rulesOf(s) });

test('approve: a repository whose files are unchanged pushes as push-light, from its worktrees too', async () => {
  const s = setup();
  try {
    const r = await approve(s);
    assert.equal(r.code, 0, r.err);
    const d = await push(s);
    assert.deepEqual(d.classes, ['push-light']);
    assert.match(d.command, /--class push-light/);
    const wt = join(s.root, 'wt');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.deepEqual((await push(s, wt)).classes, ['push-light']);
    // a change in the worktree's own tree counts, since the hook runs from there
    writeFileSync(join(wt, 'scripts', 'check.mjs'), `${CHECK}// edited\n`);
    const e = await push(s, wt);
    assert.deepEqual(e.classes, ['push-gate']);
    assert.deepEqual((await push(s)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a changed, missing or unreadable file keeps the slot, and the output says so in one line with the approve command', async () => {
  const s = setup();
  try {
    await approve(s);
    const check = join(s.repo, 'scripts', 'check.mjs');
    writeFileSync(check, `${CHECK}run("e2e");\n`);
    const changed = await push(s);
    assert.deepEqual(changed.classes, ['push-gate']);
    assert.match(changed.text, /Queued as push-gate: an approved file changed \(scripts\/check\.mjs\)\. Approve again: node .*resource-queue\.mjs push-light .*\.githooks\/pre-push package\.json scripts\/check\.mjs/);
    const line = changed.text.split('\n').filter((l) => /Approve again/.test(l));
    assert.equal(line.length, 1);
    // rewrite mode says it in the note, still one line
    const rw = await gateDecision('git push', { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rulesOf(s) });
    assert.equal(rw.action, 'rewrite');
    assert.match(rw.text, /^Queued as push-gate: an approved file changed\. Approve again with push-light/);
    assert.ok(!rw.text.includes('\n') && rw.text.length <= 160);
    // missing
    rmSync(check);
    assert.deepEqual((await push(s)).classes, ['push-gate']);
    // unreadable (a folder where the file was)
    mkdirSync(check);
    const unreadable = await push(s);
    assert.deepEqual(unreadable.classes, ['push-gate']);
    assert.match(unreadable.text, /an approved file changed \(scripts\/check\.mjs\)/);
    // approving again restores it
    rmSync(check, { recursive: true });
    writeFileSync(check, `${CHECK}run("e2e");\n`);
    assert.equal((await approve(s)).code, 0);
    assert.deepEqual((await push(s)).classes, ['push-light']);
  } finally { cleanup(s); }
});

test('a changed hook, or another hook path, keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    mkdirSync(join(s.repo, 'other'));
    writeFileSync(join(s.repo, 'other', 'pre-push'), HOOK);
    const other = await push(s, s.repo, 'git -c core.hooksPath=other push');
    assert.deepEqual(other.classes, ['push-gate']);
    // set in the repository's own config, git runs that hook: named, with the command to approve it
    git(s.repo, 'config', 'core.hooksPath', 'other');
    const viaConfig = await push(s);
    assert.deepEqual(viaConfig.classes, ['push-gate']);
    assert.match(viaConfig.text, /the pre-push hook \(other\/pre-push\) is not among the approved files\. Approve again: /);
    git(s.repo, 'config', 'core.hooksPath', '.githooks');
    writeFileSync(join(s.repo, '.githooks', 'pre-push'), `${HOOK}npx playwright test\n`);
    const edited = await push(s);
    assert.deepEqual(edited.classes, ['push-gate']);
    assert.match(edited.text, /\(\.githooks\/pre-push\)/);
  } finally { cleanup(s); }
});

test('a damaged entry keeps the slot, whatever is wrong with it', async () => {
  const s = setup();
  try {
    await approve(s);
    const good = JSON.parse(readFileSync(s.rulesFile, 'utf8'));
    const key = Object.keys(good.pushGate.repos)[0];
    const hook = '.githooks/pre-push';
    const cases = [
      'push-light', null, 7, [], {}, { class: 'push-light' }, { class: 'push-light', files: {} }, { class: 'push-light', files: [hook] },
      { class: 'push-light', files: { [hook]: '' } }, { class: 'push-light', files: { [hook]: 'abc' } }, { class: 'push-light', files: { [hook]: 7 } },
      { class: 'push-light', files: { '../x': 'a'.repeat(64), [hook]: good.pushGate.repos[key].files[hook] } },
      { class: 'no-such-class', files: good.pushGate.repos[key].files }, { class: 'push-gate', files: good.pushGate.repos[key].files },
      { files: good.pushGate.repos[key].files },
    ];
    for (const bad of cases) {
      const d = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: { [key]: bad } } } });
      assert.deepEqual(d.classes, ['push-gate'], JSON.stringify(bad));
    }
    // no entry at all: exactly as before the setting existed, no note
    const none = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: {} } } });
    assert.deepEqual(none.classes, ['push-gate']);
    assert.doesNotMatch(none.text, /Approve again|Queued as push-gate/);
    const other = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: s.env, rulesInline: { ...rulesOf(s), pushGate: { repos: { [slash(join(s.root, 'elsewhere'))]: good.pushGate.repos[key] } } } });
    assert.deepEqual(other.classes, ['push-gate']);
    assert.doesNotMatch(other.text, /Approve again/);
  } finally { cleanup(s); }
});

test('package.json counts by its scripts part, line endings do not count', async () => {
  const s = setup();
  try {
    await approve(s);
    writeFileSync(join(s.repo, 'package.json'), PKG('2.5.0').replace(/\n/g, '\r\n'));
    assert.deepEqual((await push(s)).classes, ['push-light'], 'a version bump and CRLF keep the approval');
    writeFileSync(join(s.repo, 'scripts', 'check.mjs'), CHECK.replace(/\n/g, '\r\n'));
    assert.deepEqual((await push(s)).classes, ['push-light'], 'CRLF in a script keeps it');
    writeFileSync(join(s.repo, 'package.json'), PKG('2.5.0', 'npx playwright test'));
    const d = await push(s);
    assert.deepEqual(d.classes, ['push-gate']);
    assert.match(d.text, /an approved file changed \(package\.json\)/);
    writeFileSync(join(s.repo, 'package.json'), '{ broken');
    assert.deepEqual((await push(s)).classes, ['push-gate'], 'an unparseable package.json cannot be vouched for');
  } finally { cleanup(s); }
});

test('an error in the check never blocks a push: it answers push-gate', () => {
  const boom = { get pushGate() { throw new Error('boom'); } };
  assert.deepEqual(approvedPushClass(boom, { repo: '/a', base: '/a', hookFile: '/a/h' }), { class: 'push-gate' });
  assert.deepEqual(approvedPushClass(null, null), { class: 'push-gate' });
  assert.deepEqual(approvedPushClass({ pushGate: { repos: { '/a': { class: 'push-light', files: { h: 'a'.repeat(64) } } } }, classes: [{ id: 'push-light', box: 2 }] }, { repo: '/a', base: '/a', hookFile: '/a/h' }, { read: () => { throw new Error('EIO'); } }).class, 'push-gate');
  assert.equal(fingerprint('x.txt', () => 'a\r\nb'), fingerprint('x.txt', () => 'a\nb'));
  assert.notEqual(fingerprint('x.txt', () => '# note\rnpx playwright test\n'), fingerprint('x.txt', () => '# note\nnpx playwright test\n'), 'a lone CR is not a line end');
});

test('push-light command: refuses a hook that is not among the files, names the hook, writes nothing', async () => {
  const s = setup();
  try {
    const r = await approve(s, 'package.json', 'scripts/check.mjs');
    assert.equal(r.code, 2);
    assert.match(r.err, /git would run \.githooks\/pre-push .* not among your files/);
    assert.ok(!existsSync(s.rulesFile));
    const gone = await approve(s, '.githooks/pre-push', 'scripts/nope.mjs');
    assert.equal(gone.code, 2);
    assert.match(gone.err, /cannot read scripts\/nope\.mjs/);
    const outside = await approve(s, '.githooks/pre-push', join(s.root, 'x.txt'));
    assert.equal(outside.code, 2);
    assert.ok(!existsSync(s.rulesFile));
    // a hook git would run from core.hooksPath is the one that has to be listed
    git(s.repo, 'config', 'core.hooksPath', 'other');
    mkdirSync(join(s.repo, 'other'));
    writeFileSync(join(s.repo, 'other', 'pre-push'), HOOK);
    const wrongHook = await approve(s, '.githooks/pre-push');
    assert.equal(wrongHook.code, 2);
    assert.match(wrongHook.err, /git would run other\/pre-push/);
    assert.equal((await approve(s, 'other/pre-push')).code, 0);
    // a repository with no hook, a worktree folder and a plain folder
    const bare = join(s.root, 'nohook');
    git(s.root, 'init', '-q', bare);
    assert.match((await run(s, 'push-light', bare, 'x')).err, /no pre-push hook/);
    const wt = join(s.root, 'wt');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.match((await run(s, 'push-light', wt, 'x')).err, /linked worktree/);
    assert.match((await run(s, 'push-light', s.root, 'x')).err, /not the main checkout/);
  } finally { cleanup(s); }
});

test('push-light command: keeps every other setting, lists and removes, never writes a damaged file', async () => {
  const s = setup();
  try {
    mkdirSync(join(s.root, 'home'), { recursive: true });
    const other = { cpu: { testWorkers: 3 }, pushGate: { trustSelfLeasingHooks: false, repos: { 'C:/keep/me': { class: 'push-light', files: { a: 'b'.repeat(64) } } } }, rules: [{ id: 'x', minCpuPct: 5 }] };
    writeFileSync(s.rulesFile, JSON.stringify(other));
    assert.equal((await approve(s)).code, 0);
    const after = JSON.parse(readFileSync(s.rulesFile, 'utf8'));
    assert.deepEqual(after.cpu, other.cpu);
    assert.deepEqual(after.rules, other.rules);
    assert.equal(after.pushGate.trustSelfLeasingHooks, false);
    assert.deepEqual(after.pushGate.repos['C:/keep/me'], other.pushGate.repos['C:/keep/me']);
    assert.equal(Object.keys(after.pushGate.repos).length, 2);
    // approving the same repository again replaces its entry
    assert.equal((await approve(s)).code, 0);
    assert.equal(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos).length, 2);
    const list = await run(s, 'push-light', '--list');
    assert.equal(list.code, 0);
    assert.match(list.out, /3 file\(s\): \.githooks\/pre-push, package\.json, scripts\/check\.mjs/);
    assert.match(list.out, /C:\/keep\/me/);
    const rm = await run(s, 'push-light', '--remove', s.repo);
    assert.equal(rm.code, 0);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos), ['C:/keep/me']);
    assert.deepEqual((await push(s)).classes, ['push-gate']);
    assert.equal((await run(s, 'push-light', '--remove', s.repo)).code, 1);
    // damaged files: nothing is written
    for (const text of ['{ not json', '[1]', JSON.stringify({ pushGate: [] }), JSON.stringify({ pushGate: { repos: 'x' } })]) {
      writeFileSync(s.rulesFile, text);
      const r = await approve(s);
      assert.equal(r.code, 2, text);
      assert.match(r.err, /nothing was written/);
      assert.equal(readFileSync(s.rulesFile, 'utf8'), text);
      assert.equal((await run(s, 'push-light', '--remove', s.repo)).code, 2);
      assert.equal(readFileSync(s.rulesFile, 'utf8'), text);
    }
  } finally { cleanup(s); }
});

// ---- what the approval is about: the command's form, and the hook git itself runs

/** A second repository with a heavy hook and no entry, a global git config file, and the rules for both shells. */
function other(s) {
  const b = join(s.root, 'other-app');
  mkdirSync(join(b, '.githooks'), { recursive: true });
  git(s.root, 'init', '-q', b);
  writeFileSync(join(b, '.githooks', 'pre-push'), '#!/bin/sh\nnpx playwright test\n');
  git(b, 'config', 'core.hooksPath', '.githooks');
  return b;
}
const light = async (s, command, { cwd = s.repo, shell = 'bash', env = s.env } = {}) => (await gateDecision(command, { cwd, mode: 'deny', env, shell, rulesInline: rulesOf(s) })).classes;
const heavyEnv = (s, extra) => ({ ...s.env, ...extra });

test('light needs a form the gate understands: anything else keeps the slot', async () => {
  const s = setup();
  try {
    await approve(s);
    const b = other(s);
    const bb = slash(b);
    const hooks = join(s.root, 'hp');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\nnpx playwright test\n');
    const heavy = [
      'git push --recurse-submodules=on-demand', 'git push --exec=x', 'git push --receive-pack=x',
      `cd ${bb} && git push`, `cd ${bb}; git push`, `(cd ${bb} && git push)`, `bash -c 'cd ${bb} && git push'`, `git -C ${bb} push`,
      `git --git-dir=${bb}/.git push`, `GIT_DIR=${bb}/.git git push`, 'GIT_CONFIG_COUNT=1 git push',
      `git --config-env=core.hooksPath=HP push`, `git -c core.hooksPath=${slash(hooks)} push`,
      'git push &', 'git push $(echo x)', 'git push `echo`', 'git -C "$D" push', 'cd "$D" && git push',
      // narrower forms: an option not on the list (also abbreviated), `;` after cd in bash, a redirect to a file, typographic quotes
      'git push --recurse=on-demand', 'git push --recurse-sub=on-demand', 'git push -o ci.skip', 'git push --push-option=x', 'git push --repo=x', 'git push --signed', 'git push --no-thin',
      'git push > .githooks/pre-push', 'git push 2> scripts/check.mjs', 'git push &> out.log', 'git push | cat > scripts/check.mjs', 'git push > out.log 2>&1', 'git push >> log',
      'git push ‘x’',
      'git push | tee log', 'git push | grep x | sh', 'git push > out.txt; rm -rf x', 'git -p push', 'git --no-pager push', 'env git push',
    ];
    // joined with plain steps (0.36.19): only the push is wrapped, as a light guess the queue checks again before it starts
    for (const c of ['git checkout x && git push', 'git commit -am x; git push', 'git push || true', 'git push; npm test', `cd ${slash(s.repo)}; git push`, 'echo hi\ngit push', 'git push && git push origin other', 'git push;']) assert.deepEqual(await light(s, c), ['push-light'], c);

    for (const c of heavy) assert.deepEqual(await light(s, c), ['push-gate'], c);
    // the folder named in the command decides the repository: B has no entry
    assert.deepEqual(await light(s, `cd ${bb} && git push`, { cwd: b }), ['push-gate']);
    const ok = [
      'git push', 'git push -u origin feat/x', `git -C ${slash(s.repo)} push`, `cd ${slash(s.repo)} && git push`, `cd ${slash(s.repo)} && git push origin x`,
      'git push 2>&1', 'git push > /dev/null 2>&1', 'git push 2>/dev/null', 'git push -fu origin x', 'git push --force-with-lease=main:abc --follow-tags origin', 'git push --follow-tags --no-progress -q', 'git push --no-recurse-submodules', 'git push 2>&1 | tail -5', 'git push 2>&1 | head -n 20 | grep -v x', 'git push | cat',
    ];
    for (const c of ok) assert.deepEqual(await light(s, c, { cwd: c.startsWith('git -C') ? s.root : s.repo }), ['push-light'], c);
    // a worktree of the approved repository: the folder named is the worktree
    const wt = join(s.root, 'wt');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    assert.deepEqual(await light(s, `git -C ${slash(wt)} push`, { cwd: s.root }), ['push-light']);
  } finally { cleanup(s); }
});

test('light: CDPATH makes a bare relative cd keep the slot; ./ does not; a repository with submodules gets no light push', async () => {
  const s = setup();
  try {
    await approve(s);
    // the gate's own cd handling takes absolute folders; the check itself is asked directly for the relative forms
    const at = s.root;
    assert.equal(lightPushDir('cd app && git push', at, 'bash', { CDPATH: '../y' }), null);
    assert.equal(lightPushDir('cd ./app && git push', at, 'bash', { CDPATH: '../y' }), join(at, 'app'));
    assert.equal(lightPushDir('cd ../x/app && git push', at, 'bash', { CDPATH: '../y' }), join(at, '..', 'x', 'app'));
    assert.equal(lightPushDir(`cd ${slash(s.repo)} && git push`, at, 'bash', { CDPATH: '../y' }), s.repo);
    assert.equal(lightPushDir('cd app && git push', at, 'bash', {}), join(at, 'app'));
    assert.equal(lightPushDir('cd app; git push', at, 'powershell', { CDPATH: '../y' }), join(at, 'app'));
    // push.recurseSubmodules / submodule.recurse: a .gitmodules file is the signal, no second git call
    writeFileSync(join(s.repo, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = ../x\n');
    assert.deepEqual(await light(s, 'git push'), ['push-gate']);
    const refused = await approve(s);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /submodules/);
  } finally { cleanup(s); }
});

test('light in PowerShell: the same forms, and Select-Object as a filter', async () => {
  const s = setup();
  try {
    await approve(s);
    const b = other(s);
    const r = slash(s.repo);
    const heavy = [`cd ${slash(b)}; git push`, `Set-Location ${slash(b)}; git push`, `git -C ${slash(b)} push`, '$env:GIT_DIR = "x"; git push', 'git push; git status', 'git checkout x; git push', 'git push | Out-File x', 'git push | ForEach-Object { $_ }', 'git push $(x)', '& git push',
      `cd ${slash(join(s.root, 'nonexistent'))}; git push`, 'git push > out.log', 'git push > $x', 'git push --recurse=on-demand', `cd ‘${slash(b)}’; git push`];
    for (const c of heavy) assert.deepEqual(await light(s, c, { shell: 'powershell' }), ['push-gate'], c);
    const ok = ['git push', 'git push 2>&1', 'git push 2>&1 | Select-Object -Last 5', 'git push | select -First 3', `cd ${r}; git push`, `Set-Location ${r}; git push -u origin x`, `git -C ${r} push`, 'git push 2>&1 | Select-Object -Last 5 | Select -First 1', 'git push > $null', 'git push 2>$null'];
    for (const c of ok) assert.deepEqual(await light(s, c, { shell: 'powershell', cwd: c.startsWith('git -C') ? s.root : s.repo }), ['push-light'], c);
  } finally { cleanup(s); }
});

test('git itself says which hook runs: config at any level, the environment, a worktree config', async () => {
  const s = setup();
  try {
    await approve(s);
    const hp = join(s.root, 'hp');
    mkdirSync(hp);
    writeFileSync(join(hp, 'pre-push'), '#!/bin/sh\nnpx playwright test\n');
    // the hook git runs is the approved one: light
    assert.deepEqual(await light(s, 'git push'), ['push-light']);
    // environment configuration
    const viaEnv = heavyEnv(s, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: slash(hp) });
    const e = await gateDecision('git push', { cwd: s.repo, mode: 'deny', env: viaEnv, rulesInline: rulesOf(s) });
    assert.deepEqual(e.classes, ['push-gate']);
    assert.match(e.text, /Approve again/);
    // global configuration: the local setting wins over it, so the approved hook still runs
    const glob = join(s.root, 'gitconfig');
    writeFileSync(glob, `[core]\n\thooksPath = ${slash(hp)}\n`);
    assert.deepEqual(await light(s, 'git push', { env: heavyEnv(s, { GIT_CONFIG_GLOBAL: glob }) }), ['push-light']);
    // without a local setting the global one decides
    git(s.repo, 'config', '--unset', 'core.hooksPath');
    assert.deepEqual(await light(s, 'git push', { env: heavyEnv(s, { GIT_CONFIG_GLOBAL: glob }) }), ['push-gate']);
    git(s.repo, 'config', 'core.hooksPath', '.githooks');
    // an include in the local config
    const inc = join(s.root, 'inc.cfg');
    writeFileSync(inc, `[core]\n\thooksPath = ${slash(hp)}\n`);
    git(s.repo, 'config', 'include.path', inc);
    assert.deepEqual(await light(s, 'git push'), ['push-gate']);
    git(s.repo, 'config', '--unset', 'include.path');
    assert.deepEqual(await light(s, 'git push'), ['push-light']);
    // worktree config
    git(s.repo, 'config', 'extensions.worktreeConfig', 'true');
    writeFileSync(join(s.repo, '.git', 'config.worktree'), `[core]\n\thooksPath = ${slash(hp)}\n`);
    assert.deepEqual(await light(s, 'git push'), ['push-gate']);
    rmSync(join(s.repo, '.git', 'config.worktree'));
    assert.deepEqual(await light(s, 'git push'), ['push-light']);
    // a relative core.hooksPath counts from the top of the tree, also for a push from a subfolder
    git(s.repo, 'config', 'core.hooksPath', '.githooks');
    assert.deepEqual(await light(s, 'git push', { cwd: join(s.repo, 'scripts') }), ['push-light']);
  } finally { cleanup(s); }
});

test('git cannot be asked: the slot is kept, a repository without an entry costs no git call', async () => {
  const s = setup();
  try {
    await approve(s);
    // git missing from the path: error, push-gate
    assert.deepEqual(await light(s, 'git push', { env: { ...s.env, PATH: '', Path: '' } }), ['push-gate']);
    // no entry: gitPrePushHook is never called
    const { gitPrePushHook } = await import('../hooks/lib/resource-gate.mjs');
    const calls = [];
    const ctx = { cwd: s.repo, exists: existsSync, read: (f) => readFileSync(f, 'utf8') };
    assert.ok(gitPrePushHook(ctx, s.repo, (...a) => { calls.push(a); return { status: 0, stdout: '.githooks\n' }; }));
    assert.equal(calls.length, 1);
    assert.equal(gitPrePushHook(ctx, s.repo, () => ({ status: 1, stdout: '' })), null);
    assert.equal(gitPrePushHook(ctx, s.repo, () => ({ status: 0, stdout: 'a\nb\n' })), null);
    assert.equal(gitPrePushHook(ctx, s.repo, () => { throw new Error('x'); }), null);
    // time one check in a repository with an entry (printed for the record)
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 5; i += 1) await light(s, 'git push');
    console.log('one push check with an entry: ' + (Number(process.hrtime.bigint() - t0) / 5e6).toFixed(0) + ' ms');
  } finally { cleanup(s); }
});

test('the rewrite note stays within its limit and says where the approve command is', async () => {
  const s = setup();
  try {
    await approve(s);
    for (const f of ['package.json', 'scripts/check.mjs', '.githooks/pre-push']) writeFileSync(join(s.repo, f), `${'x'.repeat(5)}\n`);
    const rw = await gateDecision('git push', { cwd: s.repo, mode: 'rewrite', env: s.env, rulesInline: rulesOf(s) });
    assert.equal(rw.action, 'rewrite');
    assert.ok(rw.text.length <= 160, String(rw.text.length));
    assert.match(rw.text, /push-light/);
    assert.match(rw.text, /docs\/resource-queue\.md/);
  } finally { cleanup(s); }
});

test('push-light command: file paths count from the repository first, then the caller; never a linked worktree copy', async () => {
  const s = setup();
  try {
    const wt = join(s.repo, '.claude', 'worktrees', 'w');
    git(s.repo, 'worktree', 'add', '-q', '-b', 'side', wt);
    const call = async (cwd, ...files) => {
      const out = []; const err = [];
      const code = await cli(['push-light', s.repo, ...files], { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    // from inside the worktree, relative names mean the repository's files
    const a = await call(wt, '.githooks/pre-push', 'package.json', 'scripts/check.mjs');
    assert.equal(a.code, 0, a.err);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos[slash(s.repo)].files).sort(), ['.githooks/pre-push', 'package.json', 'scripts/check.mjs']);
    // the worktree's own copy: refused, and the message says why
    const b = await call(s.root, slash(join(wt, 'scripts', 'check.mjs')), '.githooks/pre-push');
    assert.equal(b.code, 2);
    assert.match(b.err, /linked worktree/);
    // a file that is nowhere: names the path it looked at
    const c = await call(s.root, 'nothing/here.sh', '.githooks/pre-push');
    assert.equal(c.code, 2);
    assert.match(c.err, /cannot read nothing\/here\.sh/);
    writeFileSync(join(s.root, 'outside.txt'), 'x');
    const d = await call(s.root, 'outside.txt', '.githooks/pre-push');
    assert.equal(d.code, 2);
    assert.match(d.err, /outside the repository \(looked at .*app\/outside\.txt first, then from /);
  } finally { cleanup(s); }
});

test('push-light command: a file only the caller folder has is found there; two approvals at once keep both entries', async () => {
  const s = setup();
  try {
    const sub = join(s.repo, 'scripts');
    const out = []; const err = [];
    const code = await cli(['push-light', s.repo, '../.githooks/pre-push', 'check.mjs'], { env: s.env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: sub });
    assert.equal(code, 0, err.join('\n'));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos[slash(s.repo)].files).sort(), ['.githooks/pre-push', 'scripts/check.mjs']);
    // two approvals racing in separate processes
    const second = join(s.root, 'app2');
    mkdirSync(join(second, '.githooks'), { recursive: true });
    git(s.root, 'init', '-q', second);
    writeFileSync(join(second, '.githooks', 'pre-push'), HOOK);
    git(second, 'config', 'core.hooksPath', '.githooks');
    const launcher = new URL('../scripts/resource-queue.mjs', import.meta.url);
    const procs = [[s.repo, '.githooks/pre-push'], [second, '.githooks/pre-push']].map(([repo, f]) => new Promise((res) => {
      const c = spawn(process.execPath, [launcher.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'push-light', repo, f], { env: { ...process.env, ...s.env }, windowsHide: true, stdio: 'ignore' });
      c.on('close', (code) => res(code));
    }));
    assert.deepEqual(await Promise.all(procs), [0, 0]);
    assert.equal(Object.keys(JSON.parse(readFileSync(s.rulesFile, 'utf8')).pushGate.repos).length, 2);
  } finally { cleanup(s); }
});
