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
const ids = (scope, text) => matchRules({ scope, text, sessionId: 's1' }).map((r) => r.id);
const BRIEF = 'Fix the parser, then run npm test and report.';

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
