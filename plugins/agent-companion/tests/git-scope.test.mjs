// The git rules of a worker stopped at its context limit (handoff-limit.mjs gitCheck, lib/git-scope.mjs): cd, git -C and the paths of
// add and status stay in the worker's own tree, and no push goes to main, master, the default branch or the merge target.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { git, initRepo, tempRepo } from './git-repo.mjs';
import { gitCheck } from '../hooks/lib/handoff-limit.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const OUTSIDE = /outside your own repository and worktrees/;
const PROTECTED = /is not allowed \(main, master, the default branch or the merge target\)/;

// A repository on feat/x with one commit, a subfolder, another repository beside it and a plain folder.
function scene(branch = 'feat/x') {
  const repo = tempRepo(branch);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const root = slash(dirname(repo));
  mkdirSync(join(repo, 'sub'));
  mkdirSync(join(root, 'plain'));
  return { repo, root, other: initRepo(join(root, 'other')), plain: `${root}/plain` };
}
const pass = (cwd, ...cmds) => { for (const c of cmds) assert.equal(gitCheck(c, 'bash', cwd), null, c); };
const refuse = (cwd, why, ...cmds) => { for (const c of cmds) assert.match(String(gitCheck(c, 'bash', cwd)), why, c); };

test('git -C outside the tree is refused, inside it is allowed', () => {
  const s = scene();
  pass(s.repo, `git -C ${s.repo} status`, `git -C ${s.repo}/sub log`, 'git -C sub status', 'git -C . diff');
  refuse(s.repo, OUTSIDE, `git -C ${s.other} status`, `git -C ${s.plain} log`, `git -C ${s.root} status`, 'git -C .. status', 'git -C sub -C ../.. status', `git -C ${s.other} push origin feat/x`, 'git -C ~ status', 'git -C "../other" status');
});

test('a leading cd outside the tree is refused, inside it is allowed', () => {
  const s = scene();
  pass(s.repo, `cd ${s.repo} && git status`, 'cd sub && git add a.txt', 'cd sub && git -C .. status');
  refuse(s.repo, OUTSIDE, `cd ${s.other} && git status`, 'cd .. && git status', `cd ${s.plain}; git log`, 'cd sub || cd .. && git status', 'cd - && git status');
  // after ; the cd may have failed, so the next command is also judged from where the chain started
  refuse(s.repo, OUTSIDE, 'cd sub; git -C .. status', 'cd sub || git -C .. status');
});

test('the /c/... spelling of the own folder is read as the drive', { skip: process.platform !== 'win32' }, () => {
  const s = scene();
  const posix = s.repo.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
  pass(s.repo, `git -C ${posix} status`, `cd ${posix}/sub && git status`);
});

test('other worktrees of the same repository are part of the tree, in both directions', () => {
  const s = scene('main');
  const wt = `${s.root}/wt`;
  git(s.repo, 'worktree', 'add', '-q', '-b', 'feat/y', wt);
  pass(wt, `git -C ${s.repo} status`, `cd ${s.repo} && git log`, 'git push', 'git push origin feat/y');
  pass(s.repo, `git -C ${wt} status`, `git -C ${wt} push origin`, `cd ${wt} && git push -u origin HEAD`);
  // a push is judged on the branch of the folder it runs in
  refuse(wt, PROTECTED, `git -C ${s.repo} push`, `cd ${s.repo} && git push origin HEAD`);
});

test('a push to main or master is refused however it is spelled', () => {
  const s = scene();
  refuse(s.repo, PROTECTED, 'git push origin main', 'git push origin master', 'git push origin MAIN', 'git push -u origin main', 'git push origin HEAD:main', 'git push origin HEAD:master', 'git push origin refs/heads/main', 'git push origin heads/main', 'git push origin HEAD:refs/heads/main', `git -C ${s.repo} push origin main`, 'git add a && git commit -m "x" && git push origin main');
  assert.notEqual(gitCheck('git push origin feat/x:main', 'bash', s.repo), null);
  assert.match(String(gitCheck('git push origin main', 'powershell', s.repo)), PROTECTED);
});

test('bare git push and git push HEAD are refused on main and on master, and on a detached HEAD', () => {
  for (const branch of ['main', 'master']) {
    const s = scene(branch);
    refuse(s.repo, PROTECTED, 'git push', 'git push origin', 'git push origin HEAD', 'git push -u origin HEAD', `git -C ${s.repo} push`);
  }
  const s = scene();
  git(s.repo, 'checkout', '-q', '--detach');
  refuse(s.repo, /current branch cannot be read/, 'git push', 'git push origin HEAD');
});

test('a push of the worker own branch is allowed', () => {
  const s = scene();
  pass(s.repo, 'git push', 'git push origin', 'git push origin feat/x', 'git push -u origin HEAD', 'git push origin HEAD:feat/x', 'git push origin HEAD:refs/heads/feat/x', 'cd sub && git push', `git -C ${s.repo} push origin feat/x`, 'git add -A && git commit -m "wip" && git push origin feat/x');
});

test('the remote default branch is refused', () => {
  const s = scene();
  git(s.repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git(s.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  refuse(s.repo, PROTECTED, 'git push origin trunk', 'git push origin HEAD:trunk', `git -C ${s.repo} push origin refs/heads/trunk`);
  pass(s.repo, 'git push origin feat/x');
});

test('the merge target (guard.mergeTarget) is refused, as a branch, a ref or <remote>/<branch>', () => {
  for (const spelling of ['release/9', 'refs/heads/release/9', 'origin/release/9']) {
    const s = scene();
    git(s.repo, 'remote', 'add', 'origin', `${s.other}`);
    git(s.repo, 'config', 'guard.mergeTarget', spelling);
    refuse(s.repo, PROTECTED, 'git push origin release/9', 'git push origin HEAD:release/9');
    pass(s.repo, 'git push origin feat/x');
  }
});

test('git settings that choose the destination are followed or refused', () => {
  const set = (pairs) => {
    const s = scene();
    for (const [k, v] of pairs) git(s.repo, 'config', k, v);
    return s.repo;
  };
  const upstream = set([['push.default', 'upstream'], ['branch.feat/x.remote', 'origin'], ['branch.feat/x.merge', 'refs/heads/main']]);
  refuse(upstream, PROTECTED, 'git push', 'git push origin feat/x');
  pass(upstream, 'git push origin HEAD:feat/x');
  const matching = set([['push.default', 'matching']]);
  refuse(matching, /push\.default is matching/, 'git push', 'git push origin');
  pass(matching, 'git push origin feat/x');
  for (const pairs of [[['remote.origin.push', 'refs/heads/*:refs/heads/*']], [['remote.origin.mirror', 'true']]]) {
    const repo = set(pairs);
    refuse(repo, /push refspecs or is a mirror/, 'git push', 'git push origin feat/x');
    pass(repo, 'git push origin HEAD:feat/x');
  }
});

test('add and status: absolute and .. paths must stay in the tree', () => {
  const s = scene();
  pass(s.repo, `git add ${s.repo}/a.txt`, 'git add sub/../a.txt', 'git add -- a.txt sub/b.txt', `git status ${s.repo}/sub`, 'git status sub/..', 'cd sub && git add ../a.txt', `git -C sub add ../a.txt`);
  refuse(s.repo, OUTSIDE, `git add ${s.other}/a.txt`, `git add ${s.plain}`, 'git add ../other/a.txt', 'git add ..', 'git add sub/../../other', `git status ${s.other}`, 'git status ..', 'git add a.txt ../other/b', 'git add ~/x', 'git -C sub add ../../other/a');
});

test('without a working folder, cd, -C and an implicit push are refused and a named branch passes', () => {
  refuse(null, OUTSIDE, 'cd x && git status', 'git -C x status', 'git add ../a');
  refuse(null, /current branch cannot be read/, 'git push', 'git push origin HEAD');
  refuse(null, /not allowed/, 'git push origin main', 'git push origin HEAD:master');
  pass(null, 'git push origin feat/x', 'git status', 'git add -A');
});

test('git that does not answer in time refuses the push', () => {
  const s = scene();
  const saved = process.env.AC_GIT_SCOPE_TIMEOUT_MS;
  process.env.AC_GIT_SCOPE_TIMEOUT_MS = '1';
  try {
    refuse(s.repo, /cannot be read/, 'git push origin feat/x');
  } finally {
    process.env.AC_GIT_SCOPE_TIMEOUT_MS = saved;
  }
});

test('a cd that may be skipped leaves the command judged in every folder seen so far', () => {
  const s = scene('main');
  git(s.repo, 'worktree', 'add', '-q', '-b', 'feat/y', `${s.root}/wt`);
  refuse(s.repo, PROTECTED, 'git status || cd ../wt && git push', 'git status || cd ../wt; git push', 'git status && cd ../wt; git push', 'git status || git log && cd ../wt && git push');
  refuse(s.repo, OUTSIDE, 'git status || cd sub && git -C .. status');
  pass(s.repo, 'cd ../wt && git push', 'cd sub && git -C .. status');
});

test('PowerShell cd: ~, a provider drive and wildcards are refused, quoted or not; bash ~ is refused', () => {
  const s = scene();
  refuse(s.repo, OUTSIDE, 'cd ~', 'cd ~/x', 'cd ~ && git status');
  for (const c of ['cd ~', "cd '~'", 'cd "~/x"', "cd '~\\x'; git push", "cd '~/other'; git add -A", 'cd Temp:', "cd 'HKLM:\\x'", 'cd Env:', "cd 'sub*'", 'cd "s?b"', "cd 'a[1]'"]) {
    assert.match(String(gitCheck(c, 'powershell', s.repo)), OUTSIDE, c);
  }
  for (const c of ["Set-Location '~'", "sl '~'", "chdir '~'", "pushd '~'"]) assert.match(String(gitCheck(c, 'powershell', s.repo)), /is not git/, c);
  assert.equal(gitCheck(`cd '${s.repo}/sub'; git status`, 'powershell', s.repo), null);
});
