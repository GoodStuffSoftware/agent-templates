// The stopped worker's git rules only add refusals. Every other guard that refuses a git command today still refuses it for a push to
// main and for git run with -C. Each test runs one guard. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runHook, decisionOf } from './helpers.mjs';
import { git, initRepo, tempRepo } from './git-repo.mjs';
import { pushDeleteGuard } from '../hooks/lib/push-delete-guard.mjs';
import { gateDecision } from '../hooks/lib/resource-gate.mjs';
import { worktreeRemoveDecision } from '../hooks/lib/worktree-remove.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { WORKTREE_MARKER } from '../hooks/lib/writer-brief.mjs';
import { gitDenyReason, WORKER_BASH_DENY } from '../scripts/api-worker.mjs';

const slash = (p) => p.replace(/\\/g, '/');
const bash = (command, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command }, ...extra });
const withFx = (fn) => async () => {
  const fx = makeFixture();
  try { await fn(fx); } finally { fx.cleanup(); }
};

test('push-delete guard: deleting main is refused, with and without -C', () => {
  for (const c of ['git push origin :main', 'git push origin --delete main', 'git -C /work/repo push origin :main', 'git -C .. push --delete origin main', 'git -C /work/repo push --mirror origin']) {
    assert.ok(pushDeleteGuard({ tool_name: 'Bash', tool_input: { command: c } }, { guardInstalled: () => false }), c);
  }
});

test('resource gate: a push whose pre-push hook is heavy is refused, to main and with -C', async () => {
  const files = { '/work/app/.git/hooks/pre-push': '#!/bin/sh\nnpm test\n' };
  const norm = (p) => slash(String(p)).replace(/^[A-Za-z]:/, '');
  const have = new Set([...Object.keys(files), '/work/app', '/work/app/.git']);
  const opts = {
    cwd: '/work/app', mode: 'deny', env: { AGENT_COMPANION_HOME_OVERRIDE: '/nonexistent-home' },
    rulesInline: { classes: [{ id: 'push-gate', box: 8 }], claudeHome: '/nonexistent-home' },
    exists: (p) => have.has(norm(p)), read: (p) => { const v = files[norm(p)]; if (v === undefined) throw new Error('ENOENT'); return v; },
  };
  for (const c of ['git push origin main', 'git -C /work/app push origin main', 'git -C . push origin HEAD:main']) {
    assert.equal((await gateDecision(c, opts)).action, 'deny', c);
  }
});

test('release hold: release merges and pushes are refused, with and without -C', withFx(() => {
  const stateDir = join(process.env.AGENT_COMPANION_STATE_DIR, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'release-hold.json'), JSON.stringify({ since: '2026-03-01T12:00:00.000Z', version: '9.9.9', reason: 'test', flags: [{ name: 'guard:demo/deny' }], workers: 'handoff', clearedAt: null, writtenBy: 'release-watch' }));
  writeFileSync(join(stateDir, 'release-watch-checks.jsonl'), JSON.stringify({ at: '2026-03-01T12:00:00.000Z', event: 'hold', flags: ['guard:demo/deny'] }) + '\n');
  for (const c of ['git push origin HEAD:release/1.0.0', 'git -C /tmp/demo-clone push origin HEAD:release/1.0.0', 'git -C /tmp/demo-clone merge origin/release/1.0.0', 'git -C /tmp/demo-clone push origin main && git -C /tmp/demo-clone merge release/1.0.0']) {
    assert.equal(decisionOf(runHook('hooks/hold-message.mjs', bash(c), { args: ['--event', 'pre'] }).json), 'deny', c);
  }
}));

test('main-checkout guard: an isolated worker is refused commit, reset and switch in the main checkout through -C', withFx((fx) => {
  const main = tempRepo('main');
  writeFileSync(join(main, 'tracked.txt'), 'a\n');
  git(main, 'add', 'tracked.txt');
  git(main, 'commit', '-q', '-m', 'init');
  const wt = join(main, '.claude', 'worktrees', 'w1');
  git(main, 'worktree', 'add', '-q', wt, '-b', 'w1');
  const proj = join(fx.dir, 'projects', 'p');
  mkdirSync(join(proj, 's1', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 's1', 'subagents', 'agent-a1.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `do it ${WORKTREE_MARKER}` }] } }) + '\n');
  const extra = { agent_id: 'a1', agent_type: 'x', transcript_path: join(proj, 's1.jsonl'), cwd: wt };
  for (const c of [`git -C ${main} commit -am m`, `git -C ${main} reset --hard`, `git -C ${main} switch -c other`, `git -C ${main} commit -am m && git push origin main`]) {
    assert.equal(decisionOf(runHook('hooks/main-checkout-guard.mjs', bash(c, extra)).json), 'deny', c);
  }
}));

test('API worker: every push is refused, to main and with -C', () => {
  for (const c of ['git push origin main', 'git -C x push origin main', 'git -C /work/repo push', 'git -C x reset --hard']) assert.ok(gitDenyReason(c), c);
  for (const rule of ['Bash(git push:*)', 'Bash(git -C * push:*)', 'Bash(git -C * reset --hard:*)']) assert.ok(WORKER_BASH_DENY.includes(rule), rule);
});

test('knowledge rules: a guard record on a push to main still denies it, with and without -C', withFx((fx) => {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records: [{ id: 'no-main-push', kind: 'rule', scope: { level: 'global' }, status: 'active', enforce: 'guard', text: 'NOMAIN-TEXT', source: { by: 'operator', at: '2026-12-01T00:00:00.000Z' }, triggers: [{ on: 'before-tool', tool: '^Bash$', args: '\\bgit\\b.*\\bpush\\b.*\\bmain\\b' }] }] }));
  const env = { CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS: 'active', AGENT_COMPANION_KNOWLEDGE_BUILTINS: 'off' };
  for (const c of ['git push origin main', 'git -C /work/repo push origin main']) {
    const r = runHook('hooks/subagent-context.mjs', bash(c, { cwd: fx.dir }), { env });
    assert.equal(decisionOf(r.json), 'deny', c);
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /NOMAIN-TEXT/, c);
  }
}));

test('delegation guard: the main thread past its threshold is refused a push to main through -C', withFx((fx) => {
  const env = { CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD: 'block', CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'), CLAUDE_CODE_SESSION_ATTENDED: '1' };
  const call = (command) => runHook('hooks/delegation-guard.mjs', bash(command, { transcript_path: join(fx.dir, 'projects', 'repo', 's1.jsonl'), cwd: fx.dir, permission_mode: 'default', effort: { level: 'xhigh' } }), { env });
  for (let i = 0; i < 3; i += 1) assert.equal(decisionOf(call('git status').json), null);
  assert.equal(decisionOf(call('git -C /work/repo push origin main').json), 'deny');
}));

test('worktree remove guard: removing a linked tree that holds a link is not run as typed through git -C with an option', () => {
  const root = mkdtempSync(join(tmpdir(), `ac-test-${process.pid}-wtr-`));
  try {
    const repo = initRepo(join(root, 'repo'), 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const tree = join(root, 'tree');
    git(repo, 'worktree', 'add', '-q', '-b', 'wt', tree);
    mkdirSync(join(root, 'shared'));
    symlinkSync(join(root, 'shared'), join(tree, 'node_modules'), 'junction');
    assert.equal(worktreeRemoveDecision(`git -C ${repo} -c a=b worktree remove ${slash(tree)}`, { cwd: repo }).action, 'deny');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});
