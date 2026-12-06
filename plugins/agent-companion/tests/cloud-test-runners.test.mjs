// Cloud test runners: the registry gate, the two built-in rules behind it, and the resource queue's wait hint.
// The registry is the operator's private file config/cloud-test-runners.json under the (sandboxed) state root.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { configFilePath } from '../hooks/lib/context.mjs';
import { cloudRunnersRegistered, repoSlugFromUrl } from '../hooks/lib/cloud-runners.mjs';
import { matchRules, defaultRules } from '../hooks/lib/rules.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const REG = () => configFilePath('cloud-test-runners.json');
const registry = (repos) => ({ repos });
const oneRunner = (slug = 'acme/widgets') => registry({ [slug]: { suites: { full: { triggers: [{ account: 'a', id: 'trig_x' }] } } } });
function put(text) { mkdirSync(dirname(REG()), { recursive: true }); writeFileSync(REG(), typeof text === 'string' ? text : JSON.stringify(text)); }
const clear = () => rmSync(REG(), { force: true });
const BRIEF = 'Fix the parser, then run npm test and report.';
// A fake checkout: .git/config with an origin url (no git process). Cleaned up at exit.
const TMP = mkdtempSync(join(tmpdir(), 'cloud-gate-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });
function fakeRepo(name, url) {
  const d = join(TMP, name);
  mkdirSync(join(d, '.git'), { recursive: true });
  writeFileSync(join(d, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  return d;
}
const REPO = fakeRepo('widgets', 'https://github.com/acme/widgets.git');
const OTHER = fakeRepo('gizmos', 'git@github.com:acme/gizmos.git');
const ids = (scope, text, cwd = REPO) => matchRules({ scope, text, sessionId: 's1', cwd }).map((r) => r.id);

test('gate: closed with no file, an empty or corrupt file, no triggers; open with one trigger', () => {
  clear();
  assert.equal(cloudRunnersRegistered(), false, 'no file');
  for (const bad of ['', '{', 'null', '[]', '{"repos":[]}', '{"repos":{}}', '{"repos":{"a/b":{}}}', '{"repos":{"a/b":{"suites":{"s":{"triggers":[]}}}}}', '{"repos":{"a/b":{"suites":{"s":{"triggers":[{"account":"x"}]}}}}}']) {
    put(bad);
    assert.equal(cloudRunnersRegistered(), false, `closed for ${JSON.stringify(bad)}`);
  }
  put(oneRunner());
  assert.equal(cloudRunnersRegistered(), true);
  clear();
});

test('rules: both fire only with the gate open; the lead rule is session-start for a lead only', () => {
  clear();
  assert.ok(!ids('session-start').includes('cloud-test-lead'));
  assert.ok(!ids('spawn', BRIEF).includes('cloud-test-worker'));
  put('{ corrupt');
  assert.ok(!ids('session-start').includes('cloud-test-lead'));
  assert.ok(!ids('spawn', BRIEF).includes('cloud-test-worker'));
  put(oneRunner());
  assert.ok(ids('session-start').includes('cloud-test-lead'));
  assert.ok(ids('spawn', BRIEF).includes('cloud-test-worker'));
  assert.ok(!matchRules({ scope: 'session-start', sessionId: 's1', subagent: true }).some((r) => r.id === 'cloud-test-lead'), 'a worker does not get the lead rule');
  const lead = defaultRules().find((r) => r.id === 'cloud-test-lead');
  assert.match(lead.then, /cloud-test\.mjs" lookup/);
  assert.match(lead.then, /--suite/);
  assert.match(lead.then, /git pull --no-rebase/);
  assert.ok(lead.then.split('\n').length <= 3);
  assert.doesNotMatch(lead.then, /@/, 'the path placeholder is resolved');
  clear();
});

test('gate is per repo: a registered repo fires, an unregistered one and an unresolvable cwd do not', () => {
  put(oneRunner('acme/widgets'));
  assert.ok(ids('spawn', BRIEF, REPO).includes('cloud-test-worker'), 'registered repo');
  assert.ok(ids('session-start', '', REPO).includes('cloud-test-lead'), 'lead rule, registered repo');
  assert.ok(!ids('spawn', BRIEF, OTHER).includes('cloud-test-worker'), 'unregistered repo (another runner exists)');
  assert.ok(!ids('session-start', '', OTHER).includes('cloud-test-lead'), 'lead rule, unregistered repo');
  const sub = join(REPO, 'src', 'deep');
  mkdirSync(sub, { recursive: true });
  assert.ok(ids('spawn', BRIEF, sub).includes('cloud-test-worker'), 'a subdirectory of the repo');
  put(oneRunner('ACME/Widgets'));
  assert.ok(ids('spawn', BRIEF, REPO).includes('cloud-test-worker'), 'slug case does not matter');
  put(oneRunner('acme/widgets'));
  const noRemote = join(TMP, 'noremote');
  mkdirSync(join(noRemote, '.git'), { recursive: true });
  writeFileSync(join(noRemote, '.git', 'config'), '[core]\n\tbare = false\n');
  for (const bad of [null, '', '   ', join(TMP, 'does', 'not', 'exist'), TMP, noRemote]) {
    assert.ok(!ids('spawn', BRIEF, bad).includes('cloud-test-worker'), `no fire for cwd ${JSON.stringify(bad)}`);
    assert.ok(!ids('session-start', '', bad).includes('cloud-test-lead'), `no lead for cwd ${JSON.stringify(bad)}`);
  }
  assert.ok(!matchRules({ scope: 'spawn', text: BRIEF, sessionId: 's1' }).some((r) => r.id === 'cloud-test-worker'), 'no cwd at all');
  clear();
});

test('gate: a worktree of a registered repo fires (fake layout and a real git worktree)', () => {
  put(oneRunner('acme/widgets'));
  // fake layout: a .git FILE pointing at <main>/.git/worktrees/<name>, which has a commondir file
  const wt = join(TMP, 'widgets-wt');
  const wtGit = join(REPO, '.git', 'worktrees', 'wt1');
  mkdirSync(wtGit, { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wtGit, 'commondir'), '../..\n');
  writeFileSync(join(wt, '.git'), `gitdir: ${wtGit.replace(/\\/g, '/')}\n`);
  assert.ok(ids('spawn', BRIEF, wt).includes('cloud-test-worker'), 'fake worktree');
  assert.ok(ids('session-start', '', wt).includes('cloud-test-lead'), 'lead in a worktree');
  // real git
  const r = makeRepo('https://github.com/acme/widgets.git');
  const rw = join(TMP, 'real-wt');
  try {
    git(r.d, 'worktree', 'add', '-q', '-b', 'leg/x', rw);
    assert.ok(ids('spawn', BRIEF, rw).includes('cloud-test-worker'), 'real worktree');
    put(oneRunner('acme/other'));
    assert.ok(!ids('spawn', BRIEF, rw).includes('cloud-test-worker'), 'real worktree of an unregistered repo');
  } finally { rmSync(rw, { recursive: true, force: true }); rmSync(r.d, { recursive: true, force: true }); }
  clear();
});

test('spawn rule: does not fire on reviewer, code-review or lookup briefs', () => {
  put(oneRunner());
  for (const brief of [
    'TYPE: code-review\nROLE: reviewer\nReview the diff; do not run the full test suite.',
    'ROLE: reviewer\nCheck that npm test is green in the log.',
    'TYPE: code-review\nRead the change and say whether the e2e run was needed.',
    'ROLE: lookup\nFind where the test suite is configured.',
  ]) assert.ok(!ids('spawn', brief).includes('cloud-test-worker'), brief);
  assert.ok(ids('spawn', 'TYPE: bounded-feature\nROLE: writer\nrun npm test').includes('cloud-test-worker'), 'a writer brief still matches');
  clear();
});

test('spawn rule: matches briefs that run tests or a full regression test, misses others', () => {
  put(oneRunner());
  for (const hit of ['run npm test', 'npm run test:unit please', 'Run VITEST on it', 'then jest', 'use pytest -q', 'the e2e run', 'run the test suite', 'RUN THE TESTS', 'run the tests once', 'needs a full regression test', 'a full test run at the end']) {
    assert.ok(ids('spawn', hit).includes('cloud-test-worker'), `matches: ${hit}`);
  }
  for (const miss of ['rename the helper and update the docs', 'read the testimony file', 'add a protest banner', 'write a unit of work']) {
    assert.ok(!ids('spawn', miss).includes('cloud-test-worker'), `misses: ${miss}`);
  }
  const w = defaultRules().find((r) => r.id === 'cloud-test-worker');
  assert.match(w.then, /commit, push/);
  assert.match(w.then, /CLOUD-TEST: <branch> <sha40> \[suite\]/);
  assert.match(w.then, /git pull --no-rebase/);
  clear();
});

test('repoSlugFromUrl: https and ssh forms', () => {
  assert.equal(repoSlugFromUrl('https://github.com/acme/widgets.git'), 'acme/widgets');
  assert.equal(repoSlugFromUrl('https://github.com/acme/widgets'), 'acme/widgets');
  assert.equal(repoSlugFromUrl('git@github.com:acme/widgets.git'), 'acme/widgets');
  assert.equal(repoSlugFromUrl('ssh://git@github.com/acme/widgets.git'), 'acme/widgets');
  assert.equal(repoSlugFromUrl(''), null);
});

// ---- the queue hint --------------------------------------------------------------------------------------

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
function makeRepo(url) {
  const d = mkdtempSync(join(tmpdir(), 'cloud-hint-'));
  git(d, 'init', '-q');
  git(d, 'remote', 'add', 'origin', url);
  git(d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
  return { d, sha: git(d, 'rev-parse', 'HEAD'), branch: git(d, 'rev-parse', '--abbrev-ref', 'HEAD') };
}

// B waits behind a hog that is released after `minutes` one-minute polls; returns the CLOUD-TEST lines B logged.
async function waitedLines(repoDir, minutes) {
  const w = makeWorld({ budget: 4 });
  try {
    const hog = await w.acq({ box: 4, label: 'hog' });
    let n = 0;
    const b = await w.acq({
      box: 4, label: 'B', worktree: repoDir,
      delay: async () => { w.t += 60_000; n += 1; if (n >= minutes) hog.release(); },
    });
    b.release();
    return w.lines.filter((l) => /CLOUD-TEST/.test(l));
  } finally { w.done(); }
}

async function withHintMin(v, fn) {
  const KEY = 'CLAUDE_PLUGIN_OPTION_CLOUD_TEST_HINT_MIN';
  const was = process.env[KEY];
  if (v === undefined) delete process.env[KEY]; else process.env[KEY] = String(v);
  try { return await fn(); } finally { if (was === undefined) delete process.env[KEY]; else process.env[KEY] = was; }
}

test('queue hint: one line once past the default 10 minutes, with branch and sha, not before', async () => {
  const r = makeRepo('https://github.com/acme/widgets.git');
  try {
    put(oneRunner());
    await withHintMin(undefined, async () => {
      assert.deepEqual(await waitedLines(r.d, 5), [], 'not before the threshold');
      const lines = await waitedLines(r.d, 25);
      assert.equal(lines.length, 1, 'once per wait, however long it lasts');
      assert.ok(lines[0].includes(`CLOUD-TEST: ${r.branch} ${r.sha}`), lines[0]);
      assert.match(lines[0], /acme\/widgets/);
    });
    // ssh origin matches too
    git(r.d, 'remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git');
    await withHintMin(undefined, async () => assert.equal((await waitedLines(r.d, 12)).length, 1));
  } finally { clear(); rmSync(r.d, { recursive: true, force: true }); }
});

test('queue hint: the setting moves the threshold, 0 turns it off', async () => {
  const r = makeRepo('https://github.com/acme/widgets.git');
  try {
    put(oneRunner());
    await withHintMin(3, async () => assert.equal((await waitedLines(r.d, 5)).length, 1));
    await withHintMin(0, async () => assert.deepEqual(await waitedLines(r.d, 25), []));
  } finally { clear(); rmSync(r.d, { recursive: true, force: true }); }
});

test('queue hint: nothing without a runner for this repo, or without a registry', async () => {
  const r = makeRepo('https://github.com/acme/widgets.git');
  try {
    put(oneRunner('other/repo'));
    await withHintMin(undefined, async () => assert.deepEqual(await waitedLines(r.d, 25), [], 'registry lists another repo'));
    put('{ corrupt');
    await withHintMin(undefined, async () => assert.deepEqual(await waitedLines(r.d, 25), [], 'corrupt registry'));
    clear();
    await withHintMin(undefined, async () => assert.deepEqual(await waitedLines(r.d, 25), [], 'no registry'));
  } finally { clear(); rmSync(r.d, { recursive: true, force: true }); }
});
