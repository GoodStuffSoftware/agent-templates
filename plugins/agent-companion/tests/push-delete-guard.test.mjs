// push-delete guard: a git push that deletes remote refs needs the destructive-git ack.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { runHook, decisionOf } from './helpers.mjs';
import { pushDeleteHits, pushDeleteGuard, PUSH_DELETE_MSG } from '../hooks/lib/push-delete-guard.mjs';

const guard = (command, guardInstalled = () => false) => pushDeleteGuard({ tool_name: 'Bash', tool_input: { command } }, { guardInstalled });

// [command, denied?]
const TABLE = [
  ['git push origin :refs/heads/topic', true],
  ['git push origin :topic', true],
  ['git push origin +:topic', true],
  ["git push origin ':topic'", true],
  ['git push origin "+:refs/heads/topic"', true],
  ['git push -q origin main :old', true],
  ['git push origin --delete topic', true],
  ['git push --delete origin topic', true],
  ['git push -d origin topic', true],
  ['git push -fd origin topic', true],
  ['git push --prune origin', true],
  ['git push --mirror backup-remote', true],
  ['git -C /work/repo push origin :topic', true],
  ['cd repo && git push origin :topic', true],
  ['M=; git push origin :refs/heads/topic', true],
  ["bash -c 'git push origin :topic'", true],
  ['env GIT_TRACE=1 git push origin -d topic', true],
  ['git push -- origin :topic', true],
  ['if true; then git push origin :topic; fi', true],
  ['! git push origin -d topic', true],
  ['git push origin -- --dry-run :topic', true],
  ['git push --dry-run origin :topic', false],
  ['git push -n origin --delete topic', false],
  // allowed
  ['git push', false],
  ['git push origin main', false],
  ['git push -u origin feature/x', false],
  ['git push origin HEAD:refs/heads/x', false],
  ['git push origin $SHA:refs/heads/x', false],
  ['git push origin "${SHA}:refs/heads/x"', false],
  ['git push origin +main', false],
  ['git push origin :', false],
  ['git push -o ci.skip origin main', false],
  ['git push --force-with-lease=main:abc origin main', false],
  ['echo "git push origin :topic"', false],
  ['git commit -m "push origin :topic"', false],
  ['git push origin :topic # guard-ack: destructive-git', false],
  ['git push origin --delete topic  # guard-ack: destructive-git', false],
];

test('guard: deletes need the ack; ordinary pushes and variable sources pass', () => {
  for (const [cmd, denied] of TABLE) {
    const r = guard(cmd);
    assert.equal(Boolean(r), denied, `${denied ? 'deny' : 'allow'}: ${cmd}`);
    if (r) { assert.equal(r.mode, 'deny'); assert.equal(r.message, PUSH_DELETE_MSG); }
  }
});

test('guard: hits name the form', () => {
  assert.equal(pushDeleteHits('git push origin +:x'), 'empty-source +:x');
  assert.equal(pushDeleteHits('git push origin --delete x'), '--delete');
  assert.equal(pushDeleteHits('git push -d origin x'), '-d');
  assert.equal(pushDeleteHits('ls'), null);
});

test('guard: the merged-branch clean-up form is left to the command guard only when it is installed', () => {
  const cmd = 'git -C C:/work/repo push origin --delete topic';
  assert.ok(guard(cmd, () => false), 'no command guard: denied');
  assert.equal(guard(cmd, () => true), null, 'command guard installed: it decides');
  assert.equal(guard('git -C C:/work/repo push origin :topic', () => true), null);
  assert.ok(guard('git -C C:/work/repo push origin --delete topic && echo x', () => true), 'not the whole command: denied');
});

test('guard: option values are not mistaken for a delete, and the first deleting option names the rule', () => {
  for (const c of [
    'git push -o d origin main',
    'git push -odelete origin main',
    'git push --push-option --delete origin main',
    'git push --repo -d origin main',
    'git push -fn origin -d topic',
  ]) assert.equal(guard(c), null, c);
  for (const [c, rule] of [
    ['git push --prune --delete origin topic', '--prune'],
    ['git push -d --mirror origin topic', '-d'],
    ['git push --repo origin --delete topic', '--delete'],
    ['git -C /work/repo -c a=b push origin -d topic', '-d'],
    ['git --git-dir /work/.git push origin :topic', 'empty-source'],
    ['git push -o ci.skip origin :topic', 'empty-source'],
    ['M=; git push origin $M:refs/heads/topic', 'empty-variable-source'],
  ]) assert.equal(guard(c)?.rule, rule, c);
});

const hook = (command) => runHook('hooks/poll-guard.mjs', { tool_name: 'Bash', tool_input: { command }, session_id: 's-pd' });

test('hook: an empty-source push is denied, an acked one and a normal one are not', () => {
  const r = hook('git push origin :refs/heads/topic');
  assert.equal(decisionOf(r.json), 'deny');
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /guard-ack: destructive-git/);
  assert.notEqual(decisionOf(hook('git push origin :refs/heads/topic # guard-ack: destructive-git').json), 'deny');
  assert.notEqual(decisionOf(hook('git push origin HEAD:refs/heads/topic').json), 'deny');
});

const check = (denied, commands) => {
  for (const c of commands) assert.equal(Boolean(guard(c)), denied, `${denied ? 'deny' : 'allow'}: ${JSON.stringify(c)}`);
};

test('guard: a command that runs git for you does not hide the delete', () => {
  check(true, [
    'timeout 60 git push origin --delete main',
    'nice -n 10 git push origin :main',
    "git branch -r --merged | sed 's#origin/##' | xargs -n1 git push origin --delete",
    'timeout -s KILL 60 git push origin :main',
    'env -i git push origin :main',
    'command git push -d origin main',
    'nohup git push origin :main',
    'time -p git push origin :main',
    'stdbuf -o L git push origin :main',
    'ionice -c 3 git push origin :main',
    'sudo -u git git push origin :main',
    'timeout 60 env LANG=C nice -n 5 git push origin :main',
    'timeout 60 bash -c "git push origin :main"',
    'xargs -a /srv/u/names git push origin -d',
    'xargs -I{} git push origin :{}',
    'xargs -I % git push origin :refs/heads/%',
  ]);
  check(false, [
    'timeout 60 git push origin HEAD:feat/x',
    'nice -n 10 git push',
    "timeout 60 git commit -m 'msg'",
    'timeout 60 git status',
    'timeout 60 git push --dry-run origin :main',
    'xargs -n1 git push origin',
    'git branch --list | xargs -n1 git log -1',
    'git branch -r --merged | xargs -I{} echo git push origin --delete {}',
    'command -v git',
    'timeout 60 npm test',
  ]);
});

test('guard: a backslash-newline joins the lines before the words are read', () => {
  check(true, [
    'git -C /srv/u/tree \\\n  push origin --delete main',
    'git push origin \\\n:main',
    'git \\\npush origin :main',
    'git pu\\\nsh origin :main',
    'git push origin --del\\\nete main',
    'cd /srv/u/tree && \\\n  git push origin -d main',
    'bash -c "git push \\\norigin :main"',
    'timeout 60 \\\n  git push origin :main',
    // a backslash at the end of a comment continues nothing
    '# note \\\ngit push origin :main',
  ]);
  check(false, [
    'git push \\\n  -u origin feat/x',
    'git commit \\\n  -m "msg"',
    'git -C /srv/u/tree \\\n  status',
  ]);
});

test('guard: inside quotes a backslash before a letter stays, as bash keeps it', () => {
  check(false, ['git "pus\\h" origin :main', "git 'pus\\h' origin :main"]);
  check(true, ['git pus\\h origin :main', 'git push origin "\\\\" :main', 'bash -c "git pus\\h origin :main"']);
});

test('guard: a delete inside a command substitution is read as a command', () => {
  check(true, [
    'out=$(git push origin --delete main 2>&1)',
    'echo "$(git push origin :main)"',
    'r=`git push origin :main`',
    'echo "`git push origin :main`"',
    'x=$(echo "$(git push origin :main)")',
    'x=`echo \\`git push origin :main\\``',
    'x=$(bash -c "git push origin :main")',
    'bash -c \'x=$(git push origin :main)\'',
    'cat <<EOF\n$(git push origin :main)\nEOF',
    // no matching close: the rest of the command is judged
    'out=$(git push origin :main',
    'r=`git push origin :main',
    "out=$(git push origin :main # don't\n)",
  ]);
  check(false, [
    'out=$(git push origin HEAD:feat/x 2>&1)',
    'echo "$(git status)"',
    'git commit -m "$(printf \'msg\')"',
    "echo '$(git push origin :main)'",
    "echo $'it\\'s $(git push origin :main)'",
    'echo "\\$(git push origin :main)"',
    'git commit -m "never \\`git push origin :main\\`"',
    'git status # $(git push origin :main)',
    "cat <<'EOF'\n$(git push origin :main)\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nno `git push origin :main` here\nEOF\n)"',
  ]);
});
