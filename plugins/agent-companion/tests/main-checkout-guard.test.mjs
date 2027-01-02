// Main-checkout guard (0.31.94): a session or subagent meant to run in its own worktree that sits in the shared main
// checkout may not edit tracked files or commit / switch HEAD there; reads, untracked files, linked worktrees and sessions
// never meant to be isolated pass. Cases: (a) desktop fallback, (b) isolation "worktree" spawn that landed in the parent's
// tree, (c) a deliberate start in the main checkout.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import { WORKTREE_MARKER } from '../hooks/lib/writer-brief.mjs';
import { gitMutation, repoOf } from '../hooks/lib/main-checkout-guard.mjs';

const SID = 'lead-mcg-1';
const HOOK = 'hooks/main-checkout-guard.mjs';
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, windowsHide: true, encoding: 'utf8' });

// A real repo with one tracked file; `worktree` adds a linked worktree under .claude/worktrees.
function repo(fx) {
  const d = join(fx.dir, 'repo');
  mkdirSync(d, { recursive: true });
  git(d, 'init', '-q');
  writeFileSync(join(d, 'tracked.txt'), 'a\n');
  git(d, 'add', 'tracked.txt');
  git(d, 'commit', '-q', '-m', 'init');
  const wt = join(d, '.claude', 'worktrees', 'w1');
  git(d, 'worktree', 'add', '-q', wt, '-b', 'w1');
  return { main: d, wt };
}

const user = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const note = (text) => JSON.stringify({ type: 'system', content: text });

// Lead transcript: <project>/<session>.jsonl. Subagent transcript: <project>/<session>/subagents/agent-<id>.jsonl.
function leadTranscript(fx, lines) {
  const proj = join(fx.dir, 'projects', 'p');
  mkdirSync(proj, { recursive: true });
  const f = join(proj, `${SID}.jsonl`);
  writeFileSync(f, lines.join('\n') + '\n');
  return f;
}
function helperTranscript(fx, brief, id) {
  const proj = join(fx.dir, 'projects', 'p');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, `agent-${id}.jsonl`), user(brief) + '\n');
  return join(proj, `${SID}.jsonl`);
}

function call(fx, payload, env = {}) {
  const res = runHook(HOOK, { session_id: SID, ...payload }, { env });
  return { res, d: decisionOf(res.json), reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '' };
}

test('unit: gitMutation names mutating verbs and the -C target, ignores reads', () => {
  assert.equal(gitMutation('git status', '/x'), null);
  assert.equal(gitMutation('git worktree add ../w -b b', '/x'), null);
  assert.equal(gitMutation('git commit -m "m"', '/x').verb, 'commit');
  assert.equal(gitMutation('git switch -c b', '/x').verb, 'switch');
  assert.equal(gitMutation('git -C sub checkout main', '/x').dir.replace(/\\/g, '/').endsWith('/x/sub'), true);
});

test('unit: repoOf tells a main checkout from a linked worktree', () => {
  const fx = makeFixture();
  try {
    const { main, wt } = repo(fx);
    assert.equal(repoOf(main).main, true);
    assert.equal(repoOf(wt).main, false);
    assert.equal(repoOf(join(fx.dir, 'nowhere')), null);
  } finally { fx.cleanup(); }
});

test('(b) a worktree-isolated subagent in the main checkout is denied a tracked edit, with one recovery line', () => {
  const fx = makeFixture();
  try {
    const { main } = repo(fx);
    const tp = helperTranscript(fx, `do it\n\n${WORKTREE_MARKER} Commands already run in your worktree.`, 'a1');
    const r = call(fx, { agent_id: 'a1', agent_type: 'x', transcript_path: tp, cwd: main, tool_name: 'Edit', tool_input: { file_path: join(main, 'tracked.txt'), old_string: 'a', new_string: 'b' } });
    assert.equal(r.d, 'deny');
    assert.match(r.reason, /git worktree add/);
    assert.match(r.reason, /EnterWorktree/);
    assert.equal(r.reason.includes('\n'), false);
    assert.equal(readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).some((x) => x.guard === 'main-checkout' && typeof x.rule === 'string' && x.rule !== 'main-checkout'), true, 'the rule is the signal that marked the checkout');
  } finally { fx.cleanup(); }
});

test('(b) the same subagent is denied git commit and git switch in the main checkout, but git status and git worktree add pass', () => {
  const fx = makeFixture();
  try {
    const { main } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'a2');
    const base = { agent_id: 'a2', agent_type: 'x', transcript_path: tp, cwd: main, tool_name: 'Bash' };
    assert.equal(call(fx, { ...base, tool_input: { command: 'git commit -am m' } }).d, 'deny');
    assert.equal(call(fx, { ...base, tool_input: { command: 'git switch -c other' } }).d, 'deny');
    assert.equal(call(fx, { ...base, tool_input: { command: 'git status' } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: 'git worktree add .claude/worktrees/mine -b mine' } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: `git -C ${join(main, '.claude', 'worktrees', 'w1')} commit -am m` } }).d, null);
  } finally { fx.cleanup(); }
});

test('(b) reads, untracked files and a linked worktree are allowed', () => {
  const fx = makeFixture();
  try {
    const { main, wt } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'a3');
    const base = { agent_id: 'a3', agent_type: 'x', transcript_path: tp };
    assert.equal(call(fx, { ...base, cwd: main, tool_name: 'Read', tool_input: { file_path: join(main, 'tracked.txt') } }).d, null);
    assert.equal(call(fx, { ...base, cwd: main, tool_name: 'Write', tool_input: { file_path: join(main, 'new-handoff.md'), content: 'x' } }).d, null);
    assert.equal(call(fx, { ...base, cwd: wt, tool_name: 'Edit', tool_input: { file_path: join(wt, 'tracked.txt'), old_string: 'a', new_string: 'b' } }).d, null);
    assert.equal(call(fx, { ...base, cwd: wt, tool_name: 'Bash', tool_input: { command: 'git commit -am m' } }).d, null);
  } finally { fx.cleanup(); }
});

test('(a) a desktop session whose transcript shows the fallback notice is denied; one without the notice (c) is not', () => {
  const fx = makeFixture();
  try {
    const { main } = repo(fx);
    const edit = { cwd: main, tool_name: 'Edit', tool_input: { file_path: join(main, 'tracked.txt'), old_string: 'a', new_string: 'b' } };
    const withNote = leadTranscript(fx, [note('Could not set up the worktree for this session; it started in the project folder on the live branch.'), user('hello')]);
    assert.equal(call(fx, { ...edit, transcript_path: withNote }).d, 'deny');
    assert.equal(call(fx, { ...edit, transcript_path: withNote, tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }).d, 'deny');
    const plain = leadTranscript(fx, [user('hello')]);
    assert.equal(call(fx, { ...edit, transcript_path: plain }).d, null);
  } finally { fx.cleanup(); }
});

test('(c) a session deliberately in the main checkout keeps working: lead, no marker, even when the user message talks about the notice', () => {
  const fx = makeFixture();
  try {
    const { main } = repo(fx);
    const tp = leadTranscript(fx, [user('Could not set up the worktree; started in the project folder on the live branch. Please edit tracked.txt.')]);
    const base = { transcript_path: tp, cwd: main };
    assert.equal(call(fx, { ...base, tool_name: 'Edit', tool_input: { file_path: join(main, 'tracked.txt'), old_string: 'a', new_string: 'b' } }).d, null);
    assert.equal(call(fx, { ...base, tool_name: 'Bash', tool_input: { command: 'git commit -am m' } }).d, null);
    assert.equal(call(fx, { ...base, tool_name: 'Read', tool_input: { file_path: join(main, 'tracked.txt') } }).d, null);
    const sub = helperTranscript(fx, 'plain brief, no isolation', 'c1');
    assert.equal(call(fx, { agent_id: 'c1', agent_type: 'x', transcript_path: sub, cwd: main, tool_name: 'Bash', tool_input: { command: 'git commit -am m' } }).d, null);
  } finally { fx.cleanup(); }
});

test('main_checkout_guard off lets the deny through', () => {
  const fx = makeFixture();
  try {
    const { main } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'a4');
    const p = { agent_id: 'a4', agent_type: 'x', transcript_path: tp, cwd: main, tool_name: 'Bash', tool_input: { command: 'git commit -am m' } };
    assert.equal(call(fx, p).d, 'deny');
    assert.equal(call(fx, p, { CLAUDE_PLUGIN_OPTION_MAIN_CHECKOUT_GUARD: 'false' }).d, null);
  } finally { fx.cleanup(); }
});

test('F1: branch cleanup from anywhere passes (branch deletion never touches files or HEAD); branch rename in the main checkout is still denied', () => {
  const fx = makeFixture();
  try {
    const { main, wt } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'f1');
    const base = { agent_id: 'f1', agent_type: 'x', transcript_path: tp, tool_name: 'Bash' };
    const del = (flag) => `git ${['branch', flag, 'old'].join(' ')}`;
    assert.equal(call(fx, { ...base, cwd: wt, tool_input: { command: del('-d').replace('git ', `git -C ${main} `) } }).d, null);
    assert.equal(call(fx, { ...base, cwd: main, tool_input: { command: del('-D') } }).d, null);
    assert.equal(call(fx, { ...base, cwd: main, tool_input: { command: 'git branch -m renamed' } }).d, 'deny');
  } finally { fx.cleanup(); }
});

test('F2: after the advised worktree add, cd <worktree> && git commit passes, and the deny teaches git -C', () => {
  const fx = makeFixture();
  try {
    const { main, wt } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'f2');
    const base = { agent_id: 'f2', agent_type: 'x', transcript_path: tp, cwd: main, tool_name: 'Bash' };
    const denied = call(fx, { ...base, tool_input: { command: 'git commit -am m' } });
    assert.equal(denied.d, 'deny');
    assert.match(denied.reason, /git -C <that path>/);
    assert.equal(call(fx, { ...base, tool_input: { command: `cd ${wt} && git commit -am m` } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: `cd "${wt}"; git commit -am m` } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: `Set-Location '${wt}'; git commit -am m` } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: `pushd ${wt} && git commit -am m` } }).d, null);
    assert.equal(call(fx, { ...base, tool_input: { command: `cd ${main} && git commit -am m` } }).d, 'deny');
  } finally { fx.cleanup(); }
});

test('F3: a worker already in a worktree is pointed at its own worktree, and another repo\'s main checkout passes', () => {
  const fx = makeFixture();
  try {
    const { main, wt } = repo(fx);
    const tp = helperTranscript(fx, `x ${WORKTREE_MARKER}`, 'f3');
    const base = { agent_id: 'f3', agent_type: 'x', transcript_path: tp, cwd: wt };
    const edit = call(fx, { ...base, tool_name: 'Edit', tool_input: { file_path: join(main, 'tracked.txt'), old_string: 'a', new_string: 'b' } });
    assert.equal(edit.d, 'deny');
    assert.equal(edit.reason.includes(join(wt, 'tracked.txt')), true, 'names the same path under the worktree');
    assert.doesNotMatch(edit.reason, /git worktree add/);
    const bash = call(fx, { ...base, tool_name: 'Bash', tool_input: { command: `git -C ${main} commit -am m` } });
    assert.equal(bash.d, 'deny');
    assert.doesNotMatch(bash.reason, /git worktree add/);
    // A second repository's main checkout is not the session's to leave.
    const other = join(fx.dir, 'other');
    mkdirSync(other, { recursive: true });
    git(other, 'init', '-q');
    writeFileSync(join(other, 'o.txt'), 'a\n');
    git(other, 'add', 'o.txt');
    git(other, 'commit', '-q', '-m', 'init');
    assert.equal(call(fx, { ...base, tool_name: 'Edit', tool_input: { file_path: join(other, 'o.txt'), old_string: 'a', new_string: 'b' } }).d, null);
    assert.equal(call(fx, { ...base, cwd: main, tool_name: 'Edit', tool_input: { file_path: join(other, 'o.txt'), old_string: 'a', new_string: 'b' } }).d, null);
  } finally { fx.cleanup(); }
});

test('N5: global git options, bare stash, rm and mv count as mutators; stash list does not', () => {
  assert.equal(gitMutation('git --no-pager commit -m x', '/x').verb, 'commit');
  assert.equal(gitMutation('git stash', '/x').verb, 'stash');
  assert.equal(gitMutation('git stash push -u', '/x').verb, 'stash');
  assert.equal(gitMutation('git rm a', '/x').verb, 'rm');
  assert.equal(gitMutation('git mv a b', '/x').verb, 'mv');
  assert.equal(gitMutation('git stash list', '/x'), null);
  assert.equal(gitMutation(['git', 'branch', '-d', 'x'].join(' '), '/x'), null);
});

test('safe to allow: worktree add and read-only diffs', () => {
  for (const c of [
    'git worktree add ../w -b b',
    'git -C C:/Box/wt worktree add ../w2; git -C C:/Box/wt diff HEAD > p.diff; git -C C:/Box/w2 apply --check p.diff',
    'git apply --check p.diff',
    'git apply --stat --summary p.diff 2>&1 | head -5',
    'git apply --numstat -p1 p.diff',
    'git apply --check \\\n  p.diff',
    'git apply --check p.diff && git diff',
  ]) assert.equal(gitMutation(c, '/srv/u'), null, c);
});

test('must refuse: switch, checkout, reset, merge, commit, stash in the shared main checkout', () => {
  for (const [c, verb] of [
    ['git switch -c b', 'switch'], ['git checkout main', 'checkout'], ['git reset --hard HEAD', 'reset'],
    ['git merge other', 'merge'], ['git commit -m m', 'commit'], ['git stash', 'stash'], ['git stash pop', 'stash'],
    ['git apply --check p.diff && git switch -c b', 'switch'],
    ['git apply --check p.diff; git apply p.diff', 'apply'],
  ]) assert.equal(gitMutation(c, '/srv/u')?.verb, verb, c);
});

test('must refuse: a git apply that can write, whatever read-only flag it carries', () => {
  for (const c of [
    'git apply p.diff', 'git apply --index p.diff', 'git apply --check --apply p.diff', 'git apply --stat --app p.diff',
    'git apply --check --no-check p.diff', 'git apply --check --build-fake-ancestor f p.diff', 'git apply --check $F p.diff',
    'git apply --check "--apply" p.diff', 'git apply -3 --check p.diff', 'git apply --exclude --check p.diff',
    'git apply -- --check', 'git apply p.diff; echo --check', 'git apply --check `\n--apply p.diff',
    'git apply --check "a;b" --apply',
    'git apply p.diff # --check', 'git apply p.diff #--stat', 'git apply --check p.diff\\\n--apply p.diff', 'git apply --check p.diff\\\r\n --apply',
  ]) assert.equal(gitMutation(c, '/srv/u')?.verb, 'apply', c);
});
