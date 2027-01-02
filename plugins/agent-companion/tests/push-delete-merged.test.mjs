// push-delete guard, merged-branch exemption: real repositories with a bare remote. Each test is named after the line of the
// must-still-refuse list it proves.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { realTmpdir, makeFixture, runHook, readJsonl } from './helpers.mjs';
import { pushDeleteGuard, deletedTipMerged } from '../hooks/lib/push-delete-guard.mjs';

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
git(work, 'remote', 'set-head', 'origin', 'main');
const refused = (command, cwd = work) => Boolean(pushDeleteGuard({ tool_name: 'Bash', tool_input: { command }, cwd }, { guardInstalled: () => false }));
const fwd = (p) => p.replace(/\\/g, '/');
const heldAt = (command, minutes) => pushDeleteGuard({ tool_name: 'Bash', tool_input: { command }, cwd: work }, { guardInstalled: () => false, now: Date.now() + minutes * 60_000 });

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

test('freshness: recently fetched and merged is allowed', () => {
  assert.equal(refused('git push origin --delete merged'), false, 'reflog of the tracking ref is new');
  git(work, 'fetch', '-q', 'origin');
  assert.equal(heldAt('git push origin --delete merged', 14), null);
});

test('must refuse: stale tracking state, and say to fetch first', () => {
  assert.match(heldAt('git push origin --delete merged', 16).message, /git fetch <remote>/);
});

test('must refuse: no FETCH_HEAD and no reflog', () => {
  rmSync(join(work, '.git', 'FETCH_HEAD'), { force: true });
  rmSync(join(work, '.git', 'logs', 'refs', 'remotes'), { recursive: true, force: true });
  assert.equal(refused('git push origin --delete merged'), true);
  git(work, 'fetch', '-q', 'origin');
  assert.equal(refused('git push origin --delete merged'), false, 'a fetch makes it fresh again');
});

test('must refuse: missing tracking ref', () => {
  git(work, 'push', '-q', 'origin', 'main:refs/heads/gone');
  git(work, 'update-ref', '-d', 'refs/remotes/origin/gone');
  assert.equal(refused('git push origin --delete gone'), true);
  assert.equal(refused('git push origin --delete Merged'), true, 'another case');
  git(work, 'remote', 'set-head', 'origin', '--delete');
  assert.equal(refused('git push origin --delete merged'), true, 'no default-branch tracking ref');
  git(work, 'remote', 'set-head', 'origin', 'main');
});

test('must refuse: tracking ref that is not an ancestor of the default branch', () => {
  git(work, 'update-ref', 'refs/remotes/origin/ahead', 'refs/heads/unmerged');
  assert.equal(refused('git push origin --delete ahead'), true);
});

test('safe to allow: a tracking ref that is an ancestor, without reaching the remote', () => {
  git(work, 'config', 'remote.away.url', '/srv/u/no-such-remote.git');
  git(work, 'config', 'remote.away.fetch', '+refs/heads/*:refs/remotes/away/*');
  git(work, 'update-ref', 'refs/remotes/away/main', 'refs/heads/main');
  git(work, 'update-ref', 'refs/remotes/away/merged', 'refs/heads/merged');
  git(work, 'symbolic-ref', 'refs/remotes/away/HEAD', 'refs/remotes/away/main');
  assert.equal(refused('git push away --delete merged'), false);
});

test('must refuse: a git error', () => {
  assert.equal(refused('git push origin --delete merged', root), true, 'not a repository');
  writeFileSync(join(work, '.git', 'refs', 'remotes', 'origin', 'broken'), 'not an object id\n');
  assert.equal(refused('git push origin --delete merged'), true, 'broken ref');
  rmSync(join(work, '.git', 'refs', 'remotes', 'origin', 'broken'));
  assert.equal(refused('git push origin --delete merged'), false);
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

test('tip_merged: true when every deleted tip is in the default branch, false when one is not, null when unknown', () => {
  for (const [c, want] of [
    ['git push origin --delete merged', true],
    ['git push origin :merged', true],
    ['git push origin -d merged merged-two 2>&1 | tail -2', true],
    [`git -C ${fwd(work)} push origin +:refs/heads/merged`, true],
    ['git push origin --delete unmerged', false],
    ['git push origin --delete merged unmerged', false],
    ['git push origin :unmerged', false],
    ['git push origin --delete no-such-branch', null],
    ['git push origin --delete v1', null],
    ['git push origin --delete refs/tags/v1', null],
    ['git push origin --delete main', null],
    ['git push origin --delete "$B"', null],
    ['git push --prune origin', null],
    ['git push --mirror origin', null],
    [`bash -c 'git push origin :merged'`, null],
    ['git status', null],
  ]) assert.equal(deletedTipMerged(c, work), want, c);
  assert.equal(deletedTipMerged('git push origin :merged', null), null, 'no cwd');
  assert.equal(deletedTipMerged('git push origin :merged', root), null, 'not a repository');
  for (const c of [
    'git push origin :merged && git push origin :unmerged', 'git --git-dir=/srv/u/other/.git push origin :merged',
    'GIT_DIR=/srv/u/other/.git git push origin :merged', 'git --work-tree=/srv/u/other push origin :merged', 'pushd /srv/u; git push origin :merged',
  ]) assert.equal(deletedTipMerged(c, work), null, c);
  assert.equal(deletedTipMerged('git push origin :merged', work, { until: Date.now() - 1 }), null, 'no time left');
});

test('tip_merged is written on the refusal row', () => {
  for (const [command, want] of [['git push origin :merged', true], ['git push origin :unmerged', false]]) {
    const fx = makeFixture();
    try {
      runHook('hooks/poll-guard.mjs', { session_id: 's-pdm', tool_name: 'Bash', tool_input: { command }, cwd: work, tool_use_id: 'toolu_p' });
      const [row] = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
      assert.equal(row.tip_merged, want, command);
      assert.equal(row.tool_use_id, 'toolu_p');
    } finally { fx.cleanup(); }
  }
});

test('must refuse: a push url that differs from the fetch url, and a mergeTarget branch', () => {
  git(work, 'config', 'guard.mergeTarget', 'origin/release/x');
  assert.equal(refused('git push origin --delete release/x'), true);
  git(work, 'config', 'remote.origin.pushurl', fwd(join(root, 'elsewhere.git')));
  assert.equal(refused('git push origin --delete merged'), true);
});
