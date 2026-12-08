// 0.36.0 L16: a landed branch drops its code-index views. pr-wait (PR merged) and git-brief (`landed` says ON) kick
// `code-index.mjs sweep --landed <branch>` when code_store is on. The kick goes through the AC_CODE_INDEX_KICK_LOG seam
// (the argument list is logged instead of a detached spawn). Output must be byte-identical with and without the feature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, PLUGIN_ROOT, childEnv } from './helpers.mjs';
import { cleanGitEnv } from '../scripts/lib/git-env.mjs';

const PR_WAIT = join(PLUGIN_ROOT, 'scripts', 'pr-wait.mjs');
const GIT_BRIEF = join(PLUGIN_ROOT, 'scripts', 'git-brief.mjs');
const ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true' };
const OFF = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'false' };

// A stub gh: `pr view` answers the scenario PR, every other call (check runs, statuses) answers nothing.
const GH_STUB = `
const a = process.argv.slice(2);
if (a[0] === 'pr') process.stdout.write(process.env.PR_JSON);
`;

function prWait(state, extraEnv) {
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'gh-stub.mjs'), GH_STUB);
    const kicks = join(fx.dir, 'kicks.log');
    const pr = { number: 31, state, mergedAt: state === 'MERGED' ? '2026-12-07T00:00:00Z' : null, mergeStateStatus: 'CLEAN',
      headRefOid: 'a'.repeat(40), headRefName: 'feat/landed-x', url: 'https://github.com/o/r/pull/31' };
    const r = spawnSync(process.execPath, [PR_WAIT, '31', '--repo', 'o/r'], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: childEnv({ PR_WAIT_GH_SCRIPT: join(fx.dir, 'gh-stub.mjs'), PR_JSON: JSON.stringify(pr), PR_WAIT_POLL_MS: '20',
        PR_WAIT_POLL_MAX_MS: '40', PR_WAIT_NO_CHECKS_GRACE_MS: '50', PR_WAIT_SETTLE_MS: '20', CLAUDE_SESSION_ID: 'sess-landed',
        AC_CODE_INDEX_KICK_LOG: kicks, ...extraEnv }),
    });
    const log = existsSync(kicks) ? readFileSync(kicks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { code: r.status, stdout: r.stdout.replace(/\| \d+[a-z0-9 ]*$/m, '|'), kicks: log };
  } finally { fx.cleanup(); }
}

test('pr-wait: a merged PR kicks sweep --landed <head branch> when code_store is on', () => {
  const r = prWait('MERGED', ON);
  assert.equal(r.code, 0);
  assert.deepEqual(r.kicks, [['sweep', '--landed', 'feat/landed-x']]);
});

test('pr-wait: no kick with code_store off, unset, or a PR that is not merged', () => {
  assert.deepEqual(prWait('MERGED', OFF).kicks, []);
  assert.deepEqual(prWait('MERGED', { CLAUDE_PLUGIN_OPTION_CODE_STORE: '' }).kicks, []);
  const closed = prWait('CLOSED', ON);
  assert.equal(closed.code, 1);
  assert.deepEqual(closed.kicks, []);
});

test('pr-wait: output and exit code are identical with and without the feature', () => {
  const on = prWait('MERGED', ON);
  const off = prWait('MERGED', OFF);
  assert.equal(on.code, off.code);
  assert.equal(on.stdout, off.stdout);
});

// ---- git-brief landed

const IDENT = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...cleanGitEnv(), ...IDENT } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return String(r.stdout || '').trim();
}
function commit(repo, file) {
  writeFileSync(join(repo, file), `${file}\n${Math.random()}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `edit ${file}`);
}

// origin (bare) + work clone: feat/done is merged into main and pushed; feat/open is not.
function withRepos(fn) {
  const fx = makeFixture();
  try {
    const origin = join(fx.dir, 'origin.git');
    mkdirSync(origin, { recursive: true });
    git(fx.dir, 'init', '-q', '--bare', '-b', 'main', origin);
    const work = join(fx.dir, 'work');
    git(fx.dir, 'clone', '-q', origin, work);
    git(work, 'checkout', '-q', '-B', 'main');
    commit(work, 'a.txt');
    git(work, 'push', '-q', '-u', 'origin', 'main');
    git(work, 'remote', 'set-head', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'feat/done');
    commit(work, 'b.txt');
    git(work, 'checkout', '-q', 'main');
    git(work, 'merge', '-q', '--no-ff', '-m', 'merge done', 'feat/done');
    git(work, 'push', '-q', 'origin', 'main');
    git(work, 'checkout', '-q', '-b', 'feat/open');
    commit(work, 'c.txt');
    return fn({ work, fx });
  } finally { fx.cleanup(); }
}

function brief(work, fx, target, extraEnv) {
  const kicks = join(fx.dir, `kicks-${Math.random().toString(36).slice(2)}.log`);
  const r = spawnSync(process.execPath, [GIT_BRIEF, 'landed', target, '--cwd', work, '--no-fetch'], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, cwd: work,
    env: childEnv({ AC_CODE_INDEX_KICK_LOG: kicks, AC_GIT_BRIEF_LOCAL_TIMEOUT_MS: '60000', ...extraEnv }),
  });
  const log = existsSync(kicks) ? readFileSync(kicks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code: r.status, stdout: r.stdout, kicks: log };
}

test('git-brief landed: a landed branch kicks sweep --landed <branch> when code_store is on', () => withRepos(({ work, fx }) => {
  const r = brief(work, fx, 'feat/done', ON);
  assert.match(r.stdout, /^ON main /);
  assert.deepEqual(r.kicks, [['sweep', '--landed', 'feat/done']]);
}));

test('git-brief landed: no kick with the option off, for an unlanded branch, a sha, or the default branch', () => withRepos(({ work, fx }) => {
  assert.deepEqual(brief(work, fx, 'feat/done', OFF).kicks, []);
  const open = brief(work, fx, 'feat/open', ON);
  assert.match(open.stdout, /^NOT on main/);
  assert.deepEqual(open.kicks, []);
  const sha = git(work, 'rev-parse', 'feat/done');
  assert.deepEqual(brief(work, fx, sha, ON).kicks, []);
  assert.deepEqual(brief(work, fx, 'main', ON).kicks, []);
}));

test('git-brief landed: output is identical with and without the feature', () => withRepos(({ work, fx }) => {
  const on = brief(work, fx, 'feat/done', ON);
  const off = brief(work, fx, 'feat/done', OFF);
  assert.equal(on.stdout, off.stdout);
  assert.equal(on.code, off.code);
}));
