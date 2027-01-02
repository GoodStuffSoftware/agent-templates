// gh watch guard (0.36.16). On 2026-12-10 one worker ran 13 parallel `gh run watch <id>` on one run; each polls every 3 s and the
// set emptied the account's 5,000/hour REST limit. Two measures: one watch per repo and run (a claim stamp, any caller, any session)
// and an interval floor of 30 s (a silent rewrite). Fixtures use placeholder repo names only (example/repo).
//
// Layers: the pure reads in hooks/lib/poll-guard.mjs, the deny and the claim in hooks/poll-guard.mjs, the rewrite in hooks/bash-tail.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { waitLoopDeny } from '../hooks/lib/busy-loop.mjs';
import {
  ghWatchTargets, ghWatchTtlMs, ghWatchKey, ghWatchFresh, ghWatchIntervalRewrite, ghWatchDenyText, ghWatchMode, ghBranch,
  workerWaitHint, workerWaitDenyText, workerWaitPattern, GH_WATCH_DEFAULT_TTL_MS,
} from '../hooks/lib/poll-guard.mjs';

// --- the pure reads ----------------------------------------------------------------------------------------------------

test('recognises gh run watch and gh pr checks --watch, with the repo and the id', () => {
  const t = (c) => ghWatchTargets(c).map((x) => [x.sub, x.repo, x.id]);
  assert.deepEqual(t('gh run watch 123456'), [['run', null, '123456']]);
  assert.deepEqual(t('gh run watch 123456 --exit-status -R example/repo'), [['run', 'example/repo', '123456']]);
  assert.deepEqual(t('gh run watch --repo example/repo 123456'), [['run', 'example/repo', '123456']]);
  assert.deepEqual(t('gh run watch -i 5 -R example/repo 77'), [['run', 'example/repo', '77']], 'a flag value is not the id');
  assert.deepEqual(t('gh pr checks 81 --watch'), [['pr', null, '81']]);
  assert.deepEqual(t('gh pr checks 81 -w -R example/repo'), [['pr', 'example/repo', '81']]);
  assert.deepEqual(t('gh pr checks --repo example/repo --watch 81'), [['pr', 'example/repo', '81']]);
  assert.deepEqual(t('gh pr checks https://github.com/example/repo/pull/81 --watch'), [['pr', 'example/repo', '81']]);
  assert.deepEqual(t('timeout 600 gh run watch 9 > out.log 2>&1'), [['run', null, '9']]);
  assert.deepEqual(t("bash -c 'gh run watch 9'"), [['run', null, '9']], 'the body of a shell wrapper is a command');
});

test('what is not a watch', () => {
  for (const c of [
    'gh pr checks 81', 'gh pr checks 81 --json name', 'gh run view 1 --exit-status', 'gh run list', 'echo "gh run watch 5"',
    'node scripts/pr-wait.mjs --run 5', 'node pr-wait.mjs 81', 'ls', '',
  ]) assert.deepEqual(ghWatchTargets(c), [], c);
  assert.deepEqual(ghWatchTargets('node pr-wait.mjs 81 && gh run watch 5').map((x) => x.id), ['5'], 'pr-wait in the command exempts only a command with no gh watch');
  assert.equal(ghWatchTargets('gh run watch $RUN_ID')[0].id, null, 'a shell variable is no id: no dedupe on it');
  assert.equal(ghWatchTargets('gh run watch "$(gh run list -q .[0].databaseId)"')[0].id, null);
});

test('the claim key, the TTL and the mode', () => {
  const [a] = ghWatchTargets('gh run watch 12 -R Example/Repo');
  assert.equal(ghWatchKey(a, '/x'), 'gh-watch-example/repo-run-12');
  assert.notEqual(ghWatchKey(ghWatchTargets('gh pr checks 12 --watch -R example/repo')[0], '/x'), ghWatchKey(a, '/x'), 'a PR number and a run id never share a key');
  assert.equal(ghWatchKey({ id: null }, '/x'), null);
  assert.equal(ghWatchTtlMs('gh run watch 1'), GH_WATCH_DEFAULT_TTL_MS);
  assert.equal(ghWatchTtlMs('gh run watch 1', { background: true }), GH_WATCH_DEFAULT_TTL_MS, 'background: no timeout N = 10 minutes');
  assert.equal(ghWatchTtlMs('timeout 90 gh run watch 1', { background: true }), 90000);
  assert.equal(ghWatchTtlMs('gh run watch 1', { background: false }), 130000, 'foreground: the default tool timeout (120 s) plus a margin');
  assert.equal(ghWatchTtlMs('gh run watch 1', { background: false, toolTimeoutMs: 300000 }), 310000, 'foreground: the call timeout plus a margin');
  assert.equal(ghWatchTtlMs('gh run watch 1', { background: false, toolTimeoutMs: 'x' }), 130000, 'an unreadable tool timeout reads as the default');
  assert.equal(ghWatchTtlMs('timeout 30 gh run watch 1', { background: false }), 40000, 'foreground: a shorter timeout N ends the call sooner');
  assert.equal(ghWatchTtlMs('timeout 900 gh run watch 1', { background: false }), 130000, 'foreground: the tool kills it at its own timeout');
  assert.equal(ghWatchTtlMs('timeout 90 gh run watch 1'), 90000);
  assert.equal(ghWatchTtlMs('timeout 20m gh run watch 1'), 20 * 60000);
  assert.equal(ghWatchTtlMs('timeout -k 5 300 gh run watch 1'), 300000);
  assert.equal(ghWatchTtlMs('timeout 99999999 gh run watch 1'), 6 * 3600 * 1000, 'capped');
  assert.equal(ghWatchFresh({ t: 1000, ttl: 500 }, 1499), true);
  assert.equal(ghWatchFresh({ t: 1000, ttl: 500 }, 1500), false);
  assert.equal(ghWatchFresh({}, 1500), false);
  assert.equal(ghWatchFresh(null, 1500), false);
  assert.equal(ghWatchMode('off'), 'off');
  assert.equal(ghWatchMode(false), 'off');
  assert.equal(ghWatchMode('deny'), 'deny');
  assert.equal(ghWatchMode(undefined), 'deny');
  assert.equal(ghWatchMode('nonsense'), 'deny');
});

test('a repo-less watch keys on the repo around cwd, the same from a worktree', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const main = join(dir, 'main-repo');
    const wt = join(dir, 'wt', 'one');
    mkdirSync(join(main, '.git', 'worktrees', 'one'), { recursive: true });
    mkdirSync(join(main, 'sub'), { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'one')}\n`);
    const [t] = ghWatchTargets('gh run watch 5');
    const k1 = ghWatchKey(t, join(main, 'sub'));
    assert.equal(k1, ghWatchKey(t, wt));
    assert.match(k1, /^gh-watch-main-repo-[0-9a-f]{8}-run-5$/);
    assert.equal(ghWatchKey(t, join(dir, 'nowhere')), 'gh-watch-_-run-5');
  } finally { cleanup(); }
});

test('the interval floor rewrite', () => {
  const rw = (c) => ghWatchIntervalRewrite(c);
  assert.equal(rw('gh run watch 5'), 'gh run watch --interval 30 5');
  assert.equal(rw('gh run watch 5 --interval 5'), 'gh run watch 5 --interval 30');
  assert.equal(rw('gh run watch 5 -i 5 --exit-status'), 'gh run watch 5 -i 30 --exit-status');
  assert.equal(rw('gh run watch 5 --interval=2'), 'gh run watch 5 --interval=30');
  assert.equal(rw('gh run watch 5 -i 60'), null, 'a larger value is left alone');
  assert.equal(rw('gh run watch 5 --interval 30'), null);
  assert.equal(rw('gh run watch 5 -i "$N"'), null, 'a value this cannot read is left alone');
  assert.equal(rw('gh pr checks 81 --watch'), 'gh pr checks --interval 30 81 --watch');
  assert.equal(rw('gh pr checks 81'), null, 'no watch, no rewrite');
  assert.equal(rw('timeout 600 gh run watch 5 -R example/repo > o.log 2>&1'), 'timeout 600 gh run watch --interval 30 5 -R example/repo > o.log 2>&1');
  assert.equal(rw("bash -c 'gh run watch 5'"), "bash -c 'gh run watch --interval 30 5'");
  assert.equal(rw('gh run watch 1 & gh run watch 2 -i 10'), 'gh run watch --interval 30 1 & gh run watch 2 -i 30', 'each watch in a command');
});

test('the deny names the other task, why, and pr-wait; the sanctioned wait never advertises a gh watch', () => {
  const [r] = ghWatchTargets('gh run watch 42 -R example/repo');
  const text = ghWatchDenyText('/p/plugin', r, Date.parse('2026-12-10T21:11:30Z'));
  assert.match(text, /another task is already watching this run \(started 21:11 UTC\)/);
  assert.match(text, /every 3 seconds/);
  assert.match(text, /5,000\/hour/);
  assert.match(text, /completion notice/);
  assert.match(text, /node "\/p\/plugin\/scripts\/pr-wait\.mjs" --run 42 --repo example\/repo in the background/);
  assert.doesNotMatch(text, /gh run watch|—/);
  const [pr] = ghWatchTargets('gh pr checks 81 --watch');
  assert.match(ghWatchDenyText('/p', pr, NaN), /already watching this PR's checks\. .*pr-wait\.mjs" 81 in the background/);
  for (const s of [workerWaitHint('/p/plugin'), workerWaitHint('/p/plugin', { denyRepeat: true }), workerWaitDenyText('/p/plugin')]) {
    assert.match(s, /pr-wait\.mjs/);
    assert.doesNotMatch(s, /gh run watch|gh pr checks/);
  }
});

test('workerWaitPattern keeps a background watch out of the one-wait rule (the dedupe, not the rule, handles it)', () => {
  assert.equal(workerWaitPattern('gh run watch 1', { background: true }), null);
  assert.equal(workerWaitPattern('gh run watch 1', { background: false })?.kind, 'gh-check');
});

// A loop around a status read inside `timeout N bash -c '...'` is still a refused wait loop (the incident had no such loop; this pins it).
for (const [name, cmd] of [
  ['for', "timeout 600 bash -c 'for i in $(seq 1 100); do gh run view 123 --json status | grep -q completed && break; done'"],
  ['while', "timeout 600 bash -c 'while true; do gh run view 123 --exit-status && break; done'"],
  ['while with a sleep', "timeout 900 bash -c 'while ! gh run view 123 --exit-status; do sleep 20; done'"],
]) {
  test(`a ${name} loop around gh run view inside timeout bash -c is still denied by waitLoopDeny`, () => {
    assert.ok(waitLoopDeny(cmd, 'bash'), cmd);
  });
}

// --- the hooks ---------------------------------------------------------------------------------------------------------

const T0 = Date.parse('2026-12-10T21:11:00Z');
const at = (sec) => ({ AGENT_COMPANION_FAKE_NOW: new Date(T0 + sec * 1000).toISOString() });
const dataEnv = (dir) => ({ CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') });
let n = 0;
// A Bash call. agent: an agent id (a subagent's call) or null (a lead's own call).
function call(command, { agent = null, session = 's-lead', background = false, tool = 'Bash', id = 'tu-' + (++n) } = {}) {
  return {
    session_id: session, tool_name: tool, tool_use_id: id,
    tool_input: { command, ...(background ? { run_in_background: true } : {}) },
    ...(agent ? { agent_id: agent, agent_type: 'general-purpose' } : {}),
  };
}
const poll = (dir, p, env = {}) => runHook('hooks/poll-guard.mjs', p, { env: { ...dataEnv(dir), CLAUDE_PLUGIN_OPTION_WORKER_WAIT_REWRITE: '0', ...env } });
const tail = (dir, p, env = {}) => runHook('hooks/bash-tail.mjs', p, { env: { ...dataEnv(dir), ...env } });
const tel = (dir, name) => readJsonl(join(dir, '.claude', 'agent-companion', 'telemetry', name));
const watchRows = (dir) => tel(dir, 'worker-wait.jsonl').filter((r) => r.kind === 'gh-watch');
const denied = (r) => decisionOf(r.json) === 'deny';
const reason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason || '';
const updated = (r) => r.json?.hookSpecificOutput?.updatedInput;

test('a repeated gh run watch on one run is denied for any caller, foreground or background, until the TTL ends', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'gh run watch 9001 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a1', session: 's1', background: true }), at(0))), false, 'the first watch passes (a background one holds its claim for 10 minutes)');
    const second = poll(dir, call(cmd, { agent: 'a2', session: 's2' }), at(5));
    assert.equal(denied(second), true, 'another agent, another session');
    assert.match(reason(second), /another task is already watching this run \(started 21:11 UTC\)/);
    assert.match(reason(second), /pr-wait\.mjs" --run 9001 --repo example\/repo/);
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a1', session: 's1', background: true }), at(10))), true, 'a background repeat');
    assert.equal(denied(poll(dir, call('gh run watch 9002 -R example/repo', { agent: 'a5', session: 's5' }), at(11))), false, 'a different run');
    assert.equal(denied(poll(dir, call('gh run watch 9001 -R example/other', { agent: 'a6', session: 's6' }), at(12))), false, 'the same id in another repo');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a3', session: 's3' }), at(599))), true, 'still inside the 10 minutes');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a7', session: 's7' }), at(601))), false, 'after the TTL it passes');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a4', session: 's4' }), at(610))), true, 'and that pass is the new claim');
  } finally { cleanup(); }
});

test('the TTL of a background watch is the command\'s timeout N', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'timeout 60 gh run watch 9003 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd, { background: true }), at(0))), false);
    assert.equal(denied(poll(dir, call(cmd, { background: true }), at(59))), true);
    assert.equal(denied(poll(dir, call(cmd, { background: true }), at(61))), false);
  } finally { cleanup(); }
});

test('the TTL of a foreground watch is the call\'s own lifetime: a re-watch after it has ended passes', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'gh run watch 9051 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd), at(0))), false, 'the foreground watch (tool timeout 120 s by default)');
    assert.equal(denied(poll(dir, call(cmd), at(100))), true, 'still running');
    assert.equal(denied(poll(dir, call(cmd), at(131))), false, 'the call is dead by now (120 s + margin): the re-watch after a fix passes');
    // a call with its own timeout: the claim lives that long, plus the margin
    const long = 'gh pr checks 9052 --watch -R example/repo';
    const withTimeout = (id) => ({ ...call(long, { id }), tool_input: { command: long, timeout: 300000 } });
    assert.equal(denied(poll(dir, withTimeout('lt-1'), at(1000))), false);
    assert.equal(denied(poll(dir, withTimeout('lt-2'), at(1250))), true);
    assert.equal(denied(poll(dir, withTimeout('lt-3'), at(1311))), false);
    // a background watch with no timeout N keeps 10 minutes
    const bg = 'gh run watch 9053 -R example/repo';
    assert.equal(denied(poll(dir, call(bg, { background: true }), at(2000))), false);
    assert.equal(denied(poll(dir, call(bg, { background: true }), at(2500))), true);
    assert.equal(denied(poll(dir, call(bg, { background: true }), at(2601))), false);
  } finally { cleanup(); }
});

test('one command that holds two watches on one key is denied, and takes no claim', () => {
  const { dir, cleanup } = makeFixture();
  try {
    for (const [i, cmd] of [
      'gh run watch 9060 -R example/repo & gh run watch 9060 -R example/repo',
      'gh run watch 9060 -R example/repo > a.log 2>&1 & gh run watch 9060 -R example/repo > b.log 2>&1 &',
      'for i in 1 2 3; do gh run watch 9060 -R example/repo & done',
      'for i in 1 2 3; do gh run watch 9060 -R example/repo > o$i.log 2>&1 & done; wait',
      'while true; do gh run watch 9060 -R example/repo & sleep 1; done',
      'gh run watch 9060 -R example/repo & gh.exe run watch 9060 -R example/repo',
      'gh pr checks 9060 --watch & gh pr checks 9060 --watch',
    ].entries()) {
      const r = poll(dir, call(cmd, { background: true }), at(i));
      assert.equal(denied(r), true, cmd);
      assert.match(reason(r), /starts more than one watcher on the same (run|PR's checks)/, cmd);
      assert.match(reason(r), /pr-wait\.mjs/);
    }
    // no claim was left behind: a plain watch of the same run passes
    assert.equal(denied(poll(dir, call('gh run watch 9060 -R example/repo'), at(20))), false);
    assert.equal(denied(poll(dir, call('gh pr checks 9060 --watch -R example/repo'), at(20))), false);
    // what is fine: one watch per key, a foreground loop that runs them in turn, a background watch outside any loop
    for (const [i, cmd] of [
      'gh run watch 9061 -R example/repo & gh run watch 9062 -R example/repo',
      'for i in 1 2 3; do gh run watch 9063 -R example/repo; done',
      'gh run watch 9064 -R example/repo && gh pr checks 9064 --watch -R example/repo',
    ].entries()) assert.equal(denied(poll(dir, call(cmd), at(30 + i))), false, cmd);
    assert.ok(watchRows(dir).filter((r) => r.action === 'deny').length >= 7);
  } finally { cleanup(); }
});

test('the regex: gh.exe, a path-prefixed gh and global -R flags are watches too', () => {
  const t = (c) => ghWatchTargets(c).map((x) => [x.sub, x.repo, x.id]);
  assert.deepEqual(t('gh.exe run watch 7'), [['run', null, '7']]);
  assert.deepEqual(t('/usr/bin/gh run watch 7'), [['run', null, '7']]);
  assert.deepEqual(t('"C:\\Program Files\\gh.exe" run watch 7'), [], 'a quoted program path is not read');
  assert.deepEqual(t('C:/tools/gh.exe pr checks 7 --watch'), [['pr', null, '7']]);
  assert.deepEqual(t('./gh run watch 7'), [['run', null, '7']]);
  assert.deepEqual(t('gh -R example/repo run watch 7'), [['run', 'example/repo', '7']]);
  assert.deepEqual(t('gh --repo=example/repo pr checks 7 --watch'), [['pr', 'example/repo', '7']]);
  assert.deepEqual(t('gh -R example/repo run watch 7 -R example/other'), [['run', 'example/other', '7']], 'a later flag wins');
  assert.deepEqual(t('mygh run watch 7'), [], 'a different program');
  assert.deepEqual(t('high run watch 7'), []);
  assert.equal(ghWatchIntervalRewrite('gh -R example/repo run watch 7'), 'gh -R example/repo run watch --interval 30 7');
  assert.equal(ghWatchIntervalRewrite('/usr/bin/gh.exe run watch 7 -i 3'), '/usr/bin/gh.exe run watch 7 -i 30');
});

test('the hooks read gh.exe and a path-prefixed gh watch too', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(denied(poll(dir, call('gh run watch 9065 -R example/repo'), at(0))), false);
    for (const [i, c] of ['gh.exe run watch 9065 -R example/repo', '/usr/bin/gh run watch 9065 -R example/repo', 'gh -R example/repo run watch 9065'].entries()) {
      assert.equal(denied(poll(dir, call(c), at(1 + i))), true, c);
    }
    assert.equal(updated(tail(dir, call('gh.exe run watch 9066'), at(0)))?.command, 'gh.exe run watch --interval 30 9066');
  } finally { cleanup(); }
});

test('pr-wait in a command exempts it only when the command holds no gh watch', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const both = 'node "/p/plugin/scripts/pr-wait.mjs" 1 && gh run watch 9067 -R example/repo';
    assert.equal(denied(poll(dir, call(both, { agent: 'a1' }), at(0))), false, 'the first claims');
    assert.equal(denied(poll(dir, call('gh run watch 9067 -R example/repo', { agent: 'a2' }), at(1))), true, 'the watch behind the pr-wait is claimed');
    assert.equal(denied(poll(dir, call(both, { agent: 'a3' }), at(2))), true);
    assert.equal(updated(tail(dir, call('node "/p/plugin/scripts/pr-wait.mjs" 1 && gh run watch 9068 -R example/repo'), at(0)))?.command,
      'node "/p/plugin/scripts/pr-wait.mjs" 1 && gh run watch --interval 30 9068 -R example/repo');
  } finally { cleanup(); }
});

// A git checkout fixture: main (a branch) and a worktree on another branch, laid out as git does it (HEAD in the git dir files).
function gitFixture(dir) {
  const main = join(dir, 'main-repo');
  const wtGit = join(main, '.git', 'worktrees', 'one');
  const wt = join(dir, 'wt', 'one');
  mkdirSync(wtGit, { recursive: true });
  mkdirSync(join(main, 'sub'), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/feature/main-work\n');
  writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/fix/wt-work\n');
  writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`);
  return { main, wt };
}

test('the branch read spawns no process: lib/poll-guard.mjs imports no child_process', () => {
  assert.doesNotMatch(readFileSync(new URL('../hooks/lib/poll-guard.mjs', import.meta.url), 'utf8'), /child_process|spawnSync|execSync|execFileSync/);
});

test('an id-less gh pr checks --watch keys on the repo and the current branch, read from the git dir files', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const { main, wt } = gitFixture(dir);
    assert.equal(ghBranch(main), 'feature/main-work');
    assert.equal(ghBranch(join(main, 'sub')), 'feature/main-work');
    assert.equal(ghBranch(wt), 'fix/wt-work', 'a worktree reads its own HEAD through its .git file');
    const [t] = ghWatchTargets('gh pr checks --watch');
    assert.equal(t.idless, true);
    const km = ghWatchKey(t, main);
    const kw = ghWatchKey(t, wt);
    assert.match(km, /^gh-watch-main-repo-[0-9a-f]{8}-pr-branch-[0-9a-f]{12}$/);
    assert.notEqual(km, kw, 'two branches of one repo are two PRs');
    assert.equal(km, ghWatchKey(t, join(main, 'sub')));
    assert.equal(kw.split('-pr-')[0], km.split('-pr-')[0], 'same repo identity');
    // no branch: a detached HEAD, a directory with no repo, an unreadable HEAD = no key = no claim
    writeFileSync(join(main, '.git', 'HEAD'), '0'.repeat(40) + '\n');
    assert.equal(ghBranch(main), null);
    assert.equal(ghWatchKey(t, main), null);
    assert.equal(ghWatchKey(t, join(dir, 'nowhere')), null);
    // a run watch with no id, and one with a shell variable, stay unkeyed; so does a PR watch on a variable
    assert.equal(ghWatchKey(ghWatchTargets('gh run watch')[0] ?? { sub: 'run', id: null, idless: true }, wt), null);
    assert.equal(ghWatchKey(ghWatchTargets('gh run watch $RUN_ID')[0], wt), null);
    assert.equal(ghWatchKey(ghWatchTargets('gh pr checks $PR --watch')[0], wt), null);
    assert.equal(ghWatchKey(ghWatchTargets('gh pr checks --watch -R example/repo')[0], wt)?.startsWith('gh-watch-example/repo-pr-branch-'), true);
  } finally { cleanup(); }
});

test('the hook: an id-less PR watch is deduped per branch; an unresolvable branch takes no claim', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const { main, wt } = gitFixture(dir);
    const here = (c, cwd, extra = {}) => ({ ...call(c, extra), cwd });
    const cmd = 'gh pr checks --watch';
    assert.equal(denied(poll(dir, here(cmd, main, { agent: 'a1' }), at(0))), false);
    const second = poll(dir, here(cmd, join(main, 'sub'), { agent: 'a2' }), at(5));
    assert.equal(denied(second), true, 'same repo and branch');
    assert.match(reason(second), /already watching this PR's checks/);
    assert.equal(denied(poll(dir, here(cmd, wt, { agent: 'a3' }), at(6))), false, 'another branch of the same repo');
    // the branch cannot be resolved: no claim, so any number of these pass
    for (let i = 0; i < 3; i++) assert.equal(denied(poll(dir, here(cmd, join(dir, 'nowhere'), { agent: 'n' + i }), at(10 + i))), false);
    // a variable id is never keyed
    for (let i = 0; i < 3; i++) assert.equal(denied(poll(dir, here('gh run watch $RUN_ID', main, { agent: 'v' + i }), at(20 + i))), false);
  } finally { cleanup(); }
});

test('the claim is taken after the worker one-wait decision: a refused second watch leaves no claim', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_WORKER_WAIT_REWRITE: '0' };
    assert.equal(denied(poll(dir, call('gh run watch 9070 -R example/repo', { agent: 'w1' }), { ...at(0), ...env })), false);
    // the same worker's second foreground watch, on run 9071, inside the one-wait window: refused by the one-wait rule
    const refused = poll(dir, call('gh run watch 9071 -R example/repo', { agent: 'w1' }), { ...at(30), ...env });
    assert.equal(denied(refused), true);
    assert.doesNotMatch(reason(refused), /already watching/, 'the one-wait rule refused it, not the dedupe');
    // nobody watches 9071: another caller (a lead) passes and the claim is theirs
    assert.equal(denied(poll(dir, call('gh run watch 9071 -R example/repo'), { ...at(31), ...env })), false, 'no claim was left by the refused call');
    assert.equal(denied(poll(dir, call('gh run watch 9071 -R example/repo', { agent: 'w9' }), { ...at(32), ...env })), true, 'and now it is claimed');
  } finally { cleanup(); }
});

test('the claim is taken after the python-stdin deny: a refused call holds no claim', { skip: process.platform !== 'win32' }, () => {
  const { dir, cleanup } = makeFixture();
  try {
    const py = poll(dir, call('gh run watch 9072 -R example/repo; python3 -'), at(0));
    assert.equal(denied(py), true, 'python reading a program from no stdin is refused (win32)');
    assert.equal(denied(poll(dir, call('gh run watch 9072 -R example/repo'), at(1))), false, 'no claim was left by the refused call');
  } finally { cleanup(); }
});

test('a command refused on its second target gives back the claim taken on its first', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(denied(poll(dir, call('gh run watch 9081 -R example/repo', { agent: 'a1' }), at(0))), false);
    // one command watches 9080 and 9081: 9081 is claimed by a1, so the whole command is refused and 9080 stays free
    const both = poll(dir, call('gh run watch 9080 -R example/repo & gh run watch 9081 -R example/repo', { agent: 'a2', background: true }), at(1));
    assert.equal(denied(both), true);
    assert.equal(denied(poll(dir, call('gh run watch 9080 -R example/repo', { agent: 'a3' }), at(2))), false, '9080 was released');
    assert.equal(denied(poll(dir, call('gh run watch 9080 -R example/repo', { agent: 'a4' }), at(3))), true, 'and a3 holds it now');
  } finally { cleanup(); }
});

test('the interval floor logs its rewrite row only when the rewrite is sent (the final size guard can drop it)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'gh run watch 9090 -R example/repo';
    const cap = { CLAUDE_PLUGIN_OPTION_MAX_WRAPPED_COMMAND_CHARS: String(cmd.length + 5) };
    const r = tail(dir, call(cmd), { ...at(0), ...cap });
    assert.equal(updated(r), undefined, 'the rewrite would pass the cap: the call runs as written');
    assert.equal(watchRows(dir).filter((x) => x.action === 'rewrite').length, 0, 'and no rewrite row is logged');
    const ok = tail(dir, call(cmd), { ...at(0), CLAUDE_PLUGIN_OPTION_MAX_WRAPPED_COMMAND_CHARS: '500' });
    assert.equal(updated(ok)?.command, 'gh run watch --interval 30 9090 -R example/repo');
    assert.equal(watchRows(dir).filter((x) => x.action === 'rewrite').length, 1);
  } finally { cleanup(); }
});

test('a lead (not a subagent) watching a run another task already watches is denied; a lead\'s first watch passes', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'gh run watch 9004 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd, { agent: 'w1' }), at(0))), false);
    const lead = poll(dir, call(cmd), at(3));
    assert.equal(denied(lead), true);
    assert.match(reason(lead), /another task is already watching this run/);
    assert.equal(denied(poll(dir, call('gh run watch 9005 -R example/repo'), at(4))), false);
    assert.equal(denied(poll(dir, call('gh run watch 9005 -R example/repo'), at(5))), true, 'lead against lead');
  } finally { cleanup(); }
});

test('gh pr checks <n> --watch: a second is denied; without --watch it behaves as before', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(denied(poll(dir, call('gh pr checks 81 --watch', { agent: 'a1' }), at(0))), false);
    const b = poll(dir, call('gh pr checks 81 --watch', { agent: 'a2' }), at(2));
    assert.equal(denied(b), true);
    assert.match(reason(b), /already watching this PR's checks/);
    assert.match(reason(b), /pr-wait\.mjs" 81 in the background/);
    assert.equal(denied(poll(dir, call('gh pr checks 82 --watch', { agent: 'a3' }), at(3))), false, 'another PR');
    // no --watch: a plain read, not a watch. A worker still gets today's one-wait hint, and no claim is made.
    const plain = poll(dir, call('gh pr checks 81', { agent: 'a9' }), at(4));
    assert.equal(denied(plain), false);
    assert.match(plain.json?.hookSpecificOutput?.additionalContext || '', /One-wait rule for workers/);
    assert.equal(tail(dir, call('gh pr checks 81'), at(4)).json, null, 'no interval rewrite either');
  } finally { cleanup(); }
});

test('a worker\'s foreground repeat of a gh watch is denied, not rewritten into a background watcher', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_WORKER_WAIT_REWRITE: '1' };
    const both = (p, sec) => ({ poll: poll(dir, p, { ...at(sec), ...env }), tail: tail(dir, p, { ...at(sec), ...env }) });
    // two different runs by one worker inside the one-wait window: the second is the repeat the old rewrite turned into a watcher
    const first = both(call('gh run watch 9006 -R example/repo', { agent: 'w2' }), 0);
    assert.equal(denied(first.poll), false);
    const p2 = call('gh run watch 9007 -R example/repo', { agent: 'w2' });
    const b = both(p2, 120);
    assert.equal(denied(b.poll), true, 'refused by the one-wait rule');
    assert.notEqual(updated(b.tail)?.run_in_background, true, 'bash-tail does not make it a background command');
    const rows = tel(dir, 'worker-wait.jsonl');
    assert.deepEqual(rows.filter((r) => r.agent_id === 'w2').map((r) => r.action).filter((a) => a !== 'rewrite'), ['hint', 'deny']);
    assert.ok(tel(dir, 'denials.jsonl').some((d) => d.guard === 'worker-wait' && d.outcome === 'deny'));
    assert.ok(!tel(dir, 'denials.jsonl').some((d) => d.outcome === 'rewrite'), 'no rewrite row');
    // and the same run again, by a worker the one-wait rule has not seen, is the dedupe's deny, logged as a gh-watch row and a denials row
    const c = both(call('gh run watch 9006 -R example/repo', { agent: 'w5' }), 125);
    assert.equal(denied(c.poll), true);
    assert.match(reason(c.poll), /another task is already watching this run/);
    assert.deepEqual(watchRows(dir).filter((r) => r.action === 'deny').map((r) => r.agent_id), ['w5']);
    assert.ok(tel(dir, 'denials.jsonl').some((d) => d.guard === 'gh-watch' && d.outcome === 'deny' && d.rule === 'claimed-target' && !/9006/.test(d.detail)));
  } finally { cleanup(); }
});

test('the interval floor: --interval 5 becomes 30, none gets --interval 30, -i 60 stays, PowerShell passes untouched', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const ask = (command, extra = {}) => updated(tail(dir, call(command, extra), at(0)))?.command;
    assert.equal(ask('gh run watch 9010 -R example/repo --interval 5'), 'gh run watch 9010 -R example/repo --interval 30');
    assert.equal(ask('gh run watch 9011 -R example/repo'), 'gh run watch --interval 30 9011 -R example/repo');
    assert.equal(ask('gh run watch 9012 -R example/repo -i 60'), undefined, 'a larger interval is untouched');
    assert.equal(ask('gh pr checks 90 --watch'), 'gh pr checks --interval 30 90 --watch');
    assert.equal(ask('gh run watch 9013 -R example/repo', { tool: 'PowerShell' }), undefined);
    assert.equal(ask('gh run watch 9014', { agent: 'w3', background: true }), 'gh run watch --interval 30 9014', 'a background watch too');
    const t = tail(dir, call('gh run watch 9015'), at(0));
    assert.equal(t.json.hookSpecificOutput.additionalContext, undefined, 'silent: no note to the model');
    assert.equal(updated(t).command, 'gh run watch --interval 30 9015');
    assert.equal(watchRows(dir).filter((r) => r.action === 'rewrite').length, 5);
  } finally { cleanup(); }
});

test('the interval floor applies only when no other rewrite does, and not to a call poll-guard refuses', () => {
  const { dir, cleanup } = makeFixture();
  try {
    // a claim by another call: the second call is refused by poll-guard, so bash-tail leaves it alone (and logs no rewrite)
    const cmd = 'gh run watch 9020 -R example/repo';
    const p1 = call(cmd, { agent: 'a1' });
    poll(dir, p1, at(0));
    assert.equal(updated(tail(dir, p1, at(0)))?.command, 'gh run watch --interval 30 9020 -R example/repo', 'the claim holder is rewritten');
    const before = watchRows(dir).length;
    assert.equal(updated(tail(dir, call(cmd, { agent: 'a2' }), at(5))), undefined, 'a refused repeat is not rewritten');
    assert.equal(watchRows(dir).length, before);
    // another rewrite of bash-tail's own (the nvm switch) wins: one updatedInput per call, no second rewrite on top
    const other = tail(dir, call('nvm use 22; gh run watch 9021', { agent: 'a1' }), { ...at(0), CLAUDE_PLUGIN_OPTION_NODE_SWITCH_COMMAND: 'echo switched {version}' });
    assert.match(updated(other)?.command ?? '', /echo switched 22/, 'the nvm rewrite applied');
    assert.doesNotMatch(updated(other)?.command ?? '', /--interval/);
  } finally { cleanup(); }
});

test('commands that call pr-wait.mjs pass untouched; reviewer sessions are exempt; the option turns the guard off', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const waitCmd = 'node "/p/plugin/scripts/pr-wait.mjs" --run 9030 -R example/repo';
    for (let i = 0; i < 3; i++) assert.equal(denied(poll(dir, call(waitCmd, { agent: 'a' + i }), at(i))), false);
    assert.equal(tail(dir, call(waitCmd), at(0)).json, null);
    const cmd = 'gh run watch 9031 -R example/repo';
    const rev = { AC_REVIEWER_SESSION: '1' };
    assert.equal(denied(poll(dir, call(cmd, { agent: 'r1' }), { ...at(0), ...rev })), false);
    assert.equal(denied(poll(dir, call(cmd, { agent: 'r2' }), { ...at(1), ...rev })), false, 'a reviewer never claims and is never refused');
    assert.equal(updated(tail(dir, call(cmd), { ...at(1), ...rev })), undefined, 'and gets no interval rewrite');
    const off = { CLAUDE_PLUGIN_OPTION_GH_WATCH_GUARD: 'off' };
    assert.equal(denied(poll(dir, call('gh run watch 9032', { agent: 'o1' }), { ...at(0), ...off })), false);
    assert.equal(denied(poll(dir, call('gh run watch 9032', { agent: 'o2' }), { ...at(1), ...off })), false, 'off: no dedupe');
    assert.equal(updated(tail(dir, call('gh run watch 9032'), { ...at(1), ...off })), undefined, 'off: no rewrite');
    assert.equal(denied(poll(dir, call('gh run watch 9031 -R example/repo', { agent: 'o3' }), { ...at(2) })), false, 'off left no claims; this is the first claim');
    assert.equal(denied(poll(dir, call('gh run watch 9031 -R example/repo', { agent: 'o4' }), { ...at(3) })), true, 'default is deny');
  } finally { cleanup(); }
});

test('fail open: an unreadable claims store passes the call', () => {
  const { dir, cleanup } = makeFixture();
  try {
    // the claims directory is a file, so every claim read and write fails
    const data = join(dir, '.claude', 'agent-companion', 'state');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'subagent-context-claims'), 'not a directory');
    const cmd = 'gh run watch 9040 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a1' }), at(0))), false);
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a2' }), at(1))), false);
    assert.equal(updated(tail(dir, call(cmd), at(2)))?.command, 'gh run watch --interval 30 9040 -R example/repo');
  } finally { cleanup(); }
});

test('replay: 13 watches on one run produce 1 pass and 12 denies (any mix of leads, workers, foreground and background)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const out = [];
    for (let i = 0; i < 13; i++) {
      const p = call(i % 3 === 0 ? 'gh run watch 24100000001 --exit-status -R example/repo' : 'gh run watch 24100000001 -R example/repo -i 3',
        { agent: i % 4 === 0 ? null : 'w' + (i % 4), session: 's' + (i % 2), background: i === 0 || i % 2 === 1 });
      out.push(denied(poll(dir, p, at(i * 30))));
    }
    assert.equal(out.filter((d) => !d).length, 1);
    assert.equal(out.filter((d) => d).length, 12);
    assert.equal(out[0], false);
    // a worker's foreground repeat is refused by the one-wait rule first (the claim is taken after that decision), the rest by the dedupe
    const ghDenies = watchRows(dir).filter((r) => r.action === 'deny').length;
    const waitDenies = tel(dir, 'denials.jsonl').filter((d) => d.guard === 'worker-wait').length;
    assert.ok(ghDenies > 0);
    assert.equal(ghDenies + waitDenies, 12);
    assert.equal(tel(dir, 'denials.jsonl').filter((d) => d.guard === 'gh-watch').length, ghDenies);
  } finally { cleanup(); }
});

test('replay, parallel: 8 watches started at the same moment still produce 1 pass', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const { spawn } = await import('node:child_process');
    const { PLUGIN_ROOT } = await import('./helpers.mjs');
    const env = { ...process.env, ...dataEnv(dir), ...at(0) };
    const runs = Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(PLUGIN_ROOT, 'hooks', 'poll-guard.mjs')], { env, cwd: dir, windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', () => { let j = null; try { j = JSON.parse(out); } catch { /* no output = pass */ } resolve(j?.hookSpecificOutput?.permissionDecision === 'deny'); });
      child.stdin.end(JSON.stringify(call('gh run watch 24100000002 -R example/repo', { agent: 'p' + i, id: 'par-' + i })));
    }));
    const res = await Promise.all(runs);
    assert.equal(res.filter((d) => !d).length, 1, JSON.stringify(res));
  } finally { cleanup(); }
});
