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

// The second layers. PowerShell delete guard: anything that still looks like deleting a protected branch once backticks and quotes are gone.
// Stopped worker: outside quotes, only what can be read with certainty.
test('PowerShell backstop: quotes, continuations, comment marks, commas and assignments do not hide a delete of main', () => {
  for (const c of [
    "git push origin '\":main\"'",
    "git push origin '\"--delete\"' main",
    'git `\r\npush origin :main',
    'git `\rpush origin :main',
    'git push origin `\r\n:main',
    'echo a=#\\; git push origin :main',
    'echo `;#; git push origin :main',
    'git push origin HEAD,:main',
    '$x = git push origin :main',
    '$x=git push origin :main',
    '$script:x += git push origin :main',
    '$null = git push origin --delete main',
    'echo `a a=--% ; git push origin :main',
    'echo `a; git push origin 2>&1 :main',
    'git pu`sh origin :main',
    "git pu''sh origin :main",
    'git -C (Resolve-Path .) push origin :main',
    'git push origin -fd master',
    'git push origin main --delete',
    'git push origin :refs/heads/main',
    'git push origin :Main',
  ]) assert.equal(denied(c), true, JSON.stringify(c));
});

test('PowerShell backstop: a delete inside a wrapper string is denied', () => {
  for (const c of [
    "'git push origin :main' | iex",
    'powershell -c "git push origin :main"',
    "powershell.exe -NoProfile -Command 'git push origin --delete main'",
    'pwsh -c "git push origin :main"',
    'cmd /c "git push origin :main"',
    'cmd /c git push origin :main',
    "Start-Process git -ArgumentList 'push','origin',':main'",
    "Start-Process -FilePath git.exe -ArgumentList @('push', 'origin', '--delete', 'main')",
    'Start-Process git -ArgumentList "push origin :main" -NoNewWindow -Wait',
    'cmd /c git push --mirror origin',
    "powershell -c \"git push origin 'x':main\"",
  ]) assert.equal(denied(c), true, JSON.stringify(c));
  // A push, not a delete, and deletes that name no protected branch are left to the exact reading.
  for (const c of [
    'cmd /c git push origin HEAD:main',
    'cmd /c "git push -u origin feat/x"',
    'Start-Process git -ArgumentList push,origin,main -Wait -RedirectStandardOutput out.txt',
    'cmd /c git push origin :feat/old',
    "git commit -m 'delete the old main push path'; git push",
    'git push origin main; git branch -d topic',
    'git log --grep=push -- main',
  ]) assert.equal(denied(c), false, JSON.stringify(c));
  assert.equal(denied('cmd /c git push origin :main # guard-ack: destructive-git'), false);
});

test('PowerShell backstop: guard.mergeTarget and the default branch are protected too', () => {
  const dir = tempRepo('feat/x');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  const run = (command) => Boolean(pushDeleteGuard({ tool_name: 'PowerShell', tool_input: { command }, cwd: dir }, { guardInstalled: () => false }));
  for (const name of ['next', 'trunk']) assert.equal(run(`cmd /c git push origin :${name}`), false, name);
  git(dir, 'config', 'guard.mergeTarget', 'release/next');
  git(dir, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  for (const name of ['next', 'release/next', 'trunk']) assert.equal(run(`cmd /c git push origin :${name}`), true, name);
});

test('PowerShell: the merged-branch exception does not carry a hidden delete of main with it', () => {
  const dir = tempRepo('feat/x');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', '/srv/u/remote.git');
  for (const ref of ['main', 'gone']) git(dir, 'update-ref', `refs/remotes/origin/${ref}`, 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const run = (command) => Boolean(pushDeleteGuard({ tool_name: 'PowerShell', tool_input: { command }, cwd: dir }, { guardInstalled: () => false }));
  assert.equal(run('git push origin --delete gone'), false);
  for (const more of ['git pu`sh origin :main', "cmd /c 'git pu''sh origin :main'", '$x = git pu`sh origin :main']) {
    assert.equal(run(`git push origin --delete gone; ${more}`), true, more);
  }
});

test('Bash: a backslash-escaped push is still a push, and nothing else changes', () => {
  for (const c of [
    'git pus\\h origin :main # Push',
    'git pus\\h origin :main',
    'git \\push origin --delete main',
    'git p\\u\\s\\h -d origin main',
    'bash -c "git pus\\h origin :main"',
  ]) assert.equal(denied(c, 'Bash'), true, c);
  for (const c of [
    'git Push origin :main',
    "git commit -m 'pus\\h origin :main'",
    "git 'pus\\h' origin :main",
    'git status # pus\\h origin :main',
    'echo \\push origin :main',
    'git pus\\h origin HEAD:feat/x',
    '$x = git push origin :main',
    'cmd /c git push origin :main',
  ]) assert.equal(denied(c, 'Bash'), false, c);
});

test('PowerShell: a stopped worker is refused a quote inside a quoted argument and anything unreadable outside quotes', () => {
  for (const c of [
    "git -C '\"C:/Box/main-checkout\"' push",
    "git -C '\"../other\"' commit -m 'x'",
    "git log '\"--output=C:/Box/f\"'",
    "git diff '\"--no-index\"' '\"C:/Box/a\"' '\"C:/Box/b\"'",
    "git push origin '\":main\"'",
    "git add -- -m '\"../x\"'",
    'git log HEAD,--output=C:/Box/f',
    'git push origin HEAD,:main',
    'echo a=#\\; git push origin :main',
    'git add a=# ; git push origin :main',
    'git log HEAD#x',
    'git log @',
    'git log %H',
    'git status\rgit status',
    'git `\r\npush origin :main',
    `git add${curly(0x00A0)}a`,
    `git add a${curly(0x2019)}b`,
    `git commit -m 'x${curly(0x2019)}; git push origin main; ${curly(0x2018)}y'`,
    `git commit -m "x${curly(0x201D)}; git push origin main; ${curly(0x201C)}y"`,
    '$x = git push origin :main',
    'git pu`sh origin :main',
    "git commit -m 'it'''s'",
  ]) assert.notEqual(stopped(c), null, JSON.stringify(c));
});

test('PowerShell: a stopped worker may put anything readable inside quotes', () => {
  for (const c of [
    "git commit -m 'it''s fixed'",
    "git commit -m 'Fix a, b and #3: (done) $x @y %z {w} <v> | & `'",
    'git commit -m "Fix a, b and #3: (done) @y 100%"',
    "git commit -m 'say \"hi\" now'",
    "git commit -a -m 'line one\nline two, #2'",
    "git add 'a,b.txt' 'c#d.txt'", 'git status\r\ngit status',
    "git add -A && git commit -m 'wip' && git push origin 'HEAD:feat/x'",
  ]) assert.equal(stopped(c), null, JSON.stringify(c));
});
