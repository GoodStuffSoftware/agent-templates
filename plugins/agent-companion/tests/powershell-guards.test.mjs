// 0.36.31: the stopped-worker git rules and the push-delete guard read a PowerShell command as PowerShell: a backslash is an ordinary
// character and a quoted argument ends at its closing quote. Parse facts were checked in Windows PowerShell 5.1.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { git, initRepo, tempRepo } from './git-repo.mjs';
import { gitCheck } from '../hooks/lib/handoff-limit.mjs';
import { pushDeleteGuard, deletedTipMerged } from '../hooks/lib/push-delete-guard.mjs';

const repo = tempRepo('feat/x');
git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');

const stopped = (c, shell = 'powershell') => gitCheck(c, shell, repo);
const denied = (command, tool = 'PowerShell') => Boolean(pushDeleteGuard({ tool_name: tool, tool_input: { command } }, { guardInstalled: () => false }));
const curly = (n) => String.fromCharCode(n);
const D = 'git push origin :main';

test('the normal push, commit and status forms stay allowed in both shells', () => {
  for (const c of ['git push', 'git push origin HEAD:feat/x', 'git push -u origin feat/x', "git commit -m 'msg'", 'git commit -m "msg"', 'git status',
    "git commit -m 'Rename \"foo\" to bar'", "git push origin 'feat/x'; git status", 'git add .\\src\\a.js', "git add -A && git commit -m 'wip'"]) {
    for (const [shell, tool] of [['bash', 'Bash'], ['powershell', 'PowerShell']]) {
      assert.equal(stopped(c, shell), null, `${shell}: ${c}`);
      assert.equal(denied(c, tool), false, `${tool}: ${c}`);
    }
  }
});

test('PowerShell: a stopped worker is refused what runs differently from how it reads', () => {
  for (const c of [
    'git add a\\;git push origin :main',
    'git add -- a\\;git push --force origin main',
    "git add a\\;iex 'Set-Location C:\\Box; git push origin main'",
    'cd C:\\Box\\; git push origin :main',
    "git push 'origin'main",
    "git push origin 'feat/x'main",
    "git push origin 'x':main",
    "git push origin 'feat/x'#main",
    'git add a`;git push origin :main',
    "git add a`';git push origin :main",
    'git push --% origin x ; :old',
    'git add --% a',
    `$(${D})`, `@(${D})`, `echo "$(${D})"`,
    `git commit -m @'\nm\n'@`, `git commit -m @"\nm\n"@`,
    `git push origin ${curly(0x2018)}main${curly(0x2019)}`, `git push origin ${curly(0x201C)}main${curly(0x201D)}`,
    `git push origin ${curly(0x2013)}delete x`, `git push ${curly(0x2014)}force origin main`,
    `& ${D}`, "& 'git' push origin :main", `. ${D}`, `iex '${D}'`, `Invoke-Expression "${D}"`,
    `git status\n${D}`, `git status\r${D}`, 'git `\npush origin :main', 'git push origin `\n :main',
    "git commit -m 'a b\\' -m 'c --amend d'",
    "git commit -m 'say \"hi there\" now'",
    "git -C '' status push origin main",
    'git log a\\ --output=f',
    'git add @args',
  ]) assert.notEqual(stopped(c), null, JSON.stringify(c));
});

test('Bash keeps its reading of a backslash and of joined quoted text', () => {
  for (const c of ['git add a\\;git push origin :main', "git push 'origin'main", "git push origin 'feat/x'main", "git commit -m 'a b\\' -m 'c --amend d'"]) {
    assert.equal(stopped(c, 'bash'), null, c);
  }
  assert.equal(denied('git add a\\;git push origin :main', 'Bash'), false);
});

test('PowerShell: the delete guard sees the delete however PowerShell would run it', () => {
  for (const c of [
    'git add a\\;git push origin :main',
    'cd C:\\Box\\; git push origin :main',
    "git push origin 'x':main",
    'echo a`b; git push origin :main',
    'git push --% origin x ; :old',
    `$(${D})`, `@(${D})`, `echo "$(${D})"`, `echo @"\n$(${D})\n"@`,
    `git commit -m @'\ndon't\n'@\n${D}`,
    `<# don't #> ${D}`,
    `git push origin ${curly(0x2018)}:main${curly(0x2019)}`, `git push origin ${curly(0x201C)}:main${curly(0x201D)}`,
    `& ${D}`, "& 'git' push origin :main", `. ${D}`, ".'git' push origin :main", '& "C:\\Box\\bin\\git.exe" push origin :main',
    `iex '${D}'`, `Invoke-Expression "${D}"`,
    `git status\n${D}`, `echo a\r${D}`, 'git `\npush origin :main', 'git push origin `\n :main', 'git push `\n--delete origin x',
    `&{${D}}`,
  ]) assert.equal(denied(c), true, JSON.stringify(c));
  for (const c of [
    "git push origin 'feat/x'#:main",
    `git push origin ${curly(0x2013)}delete x`, // git gets the dash as written: not an option
    "git commit -m @'\ngit push origin :main\n'@",
    'git status <# git push origin :main #>',
    `${D} # guard-ack: destructive-git`,
  ]) assert.equal(denied(c), false, JSON.stringify(c));
});

test('the merged-tip lookup follows a PowerShell folder change or says it does not know', () => {
  // `gone` is merged in the repository in `one` and not in the one in `two`.
  const root = dirname(initRepo(join(dirname(tempRepo()), 'seed')));
  const make = (name, ahead) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    if (ahead) git(dir, 'commit', '-q', '--allow-empty', '-m', 'ahead');
    git(dir, 'update-ref', 'refs/remotes/origin/gone', 'HEAD');
    return dir;
  };
  const one = make('one', false);
  make('two', true);
  const tip = (c, shell = 'powershell') => deletedTipMerged(c, one, { shell });
  const del = 'git push origin --delete gone';
  assert.equal(tip(del), true);
  for (const cd of ['Set-Location', 'sl', 'chdir', 'cd', 'Push-Location', 'pushd', 'Set-Location -Path', 'Set-Location -LiteralPath']) {
    assert.equal(tip(`${cd} ..\\two; ${del}`), false, cd);
  }
  for (const c of ['Set-Location $x', "sl '~'", 'chdir -', 'Set-Location -PassThru ..\\two', 'popd', "iex 'Set-Location ..\\two'", '. .\\move.ps1', 'Set-Location (Get-Item ..\\two)']) {
    assert.equal(tip(`${c}; ${del}`), null, c);
  }
  assert.equal(tip(`cd ../two && ${del}`, 'bash'), false);
});
