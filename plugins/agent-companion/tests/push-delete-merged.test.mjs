// push-delete guard, merged-branch exemption: real repositories with a bare remote. Each test is named after the line of the
// must-still-refuse list it proves.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir } from './helpers.mjs';
import { pushDeleteGuard } from '../hooks/lib/push-delete-guard.mjs';

const root = mkdtempSync(join(realTmpdir(), `ac-pdm-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd, name) => { writeFileSync(join(cwd, name), name); git(cwd, 'add', name); git(cwd, 'commit', '-q', '-m', name); };

const bare = join(root, 'remote.git');
const work = join(root, 'work');
git(root, 'init', '-q', '--bare', '-b', 'main', bare);
git(root, 'init', '-q', '-b', 'main', work);
git(work, 'remote', 'add', 'origin', bare);
commit(work, 'a');
for (const b of ['merged', 'merged-two', 'release/x', 'backup/merged-old']) git(work, 'branch', b);
git(work, 'switch', '-q', '-c', 'unmerged');
commit(work, 'b');
git(work, 'branch', 'backup/unmerged-old');
git(work, 'switch', '-q', 'main');
commit(work, 'c');
git(work, 'tag', 'v1');
git(work, 'push', '-q', 'origin', '--all');
git(work, 'push', '-q', 'origin', 'v1');
// A branch that gained a commit on the remote that this clone does not have.
const other = join(root, 'other');
git(root, 'clone', '-q', bare, other);
git(work, 'push', '-q', 'origin', 'main:refs/heads/moved');
git(other, 'fetch', '-q', 'origin');
git(other, 'switch', '-q', 'moved');
commit(other, 'd');
git(other, 'push', '-q', 'origin', 'moved');

const refused = (command, cwd = work) => Boolean(pushDeleteGuard({ tool_name: 'Bash', tool_input: { command }, cwd }, { guardInstalled: () => false }));
const fwd = (p) => p.replace(/\\/g, '/');

test('safe to allow: a delete of merged branches', () => {
  for (const c of [
    'git push origin --delete merged',
    'git push origin -d merged merged-two',
    'git push --delete origin refs/heads/merged',
    'git push -q origin --delete backup/merged-old',
    'git push origin --delete merged 2>&1 | tail -2',
    'git push origin --delete merged; echo done',
    `git -C ${fwd(work)} push origin --delete merged`,
    `cd ${fwd(work)} && git push origin --delete merged`,
  ]) assert.equal(refused(c), false, c);
  assert.equal(refused(`git -C ${fwd(work)} push origin --delete merged`, root), false);
});

test('must refuse: delete of a ref whose tip is not in the default branch and has no verified backup', () => {
  for (const c of [
    'git push origin --delete unmerged',
    'git push origin --delete merged unmerged',
    'git push origin --delete moved',
    'git push origin --delete no-such-branch',
    'git push origin --delete v1',
    'git push origin --delete main',
    'git push origin --delete merged && git push origin --delete unmerged',
    'git push origin main:merged && git push origin --delete merged',
    'git fetch -q; git push origin --delete merged',
    'git push origin --delete "$B"',
    'git push origin --delete merged $B',
    'git push origin --delete merged --force',
    'git -c remote.origin.url=/srv/u/x push origin --delete merged',
    `git -C ${fwd(join(root, 'nowhere'))} push origin --delete merged`,
    `git push ${fwd(bare)} --delete merged`,
  ]) assert.equal(refused(c), true, c);
  assert.equal(refused('git push origin --delete merged', null), true, 'no cwd');
});

test('must refuse: empty-source refspec from an empty variable', () => {
  for (const c of [
    'git push origin :merged',
    'git push origin :refs/heads/merged',
    'M=; git push origin $M:refs/heads/unmerged',
    'M=""; git push origin "$M:refs/heads/unmerged"',
    "M=''\ngit push origin ${M}:unmerged",
  ]) assert.equal(refused(c), true, c);
  assert.equal(refused('M=; M=$(git rev-parse HEAD); git push origin $M:refs/heads/x'), false, 'filled again before the push');
});

test('must refuse: --mirror and --prune', () => {
  for (const c of ['git push --mirror origin', 'git push --prune origin', 'git push origin --prune --delete merged']) assert.equal(refused(c), true, c);
});

test('must refuse: delete of a backup/* ref holding unique commits', () => {
  assert.equal(refused('git push origin --delete backup/unmerged-old'), true);
});

test('must refuse: a push url that differs from the fetch url, and a mergeTarget branch', () => {
  git(work, 'config', 'guard.mergeTarget', 'origin/release/x');
  assert.equal(refused('git push origin --delete release/x'), true);
  git(work, 'config', 'remote.origin.pushurl', fwd(join(root, 'elsewhere.git')));
  assert.equal(refused('git push origin --delete merged'), true);
});
