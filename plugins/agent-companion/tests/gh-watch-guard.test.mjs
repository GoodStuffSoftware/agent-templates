// gh watch guard (0.36.16). On 2026-12-10 one worker ran 13 parallel `gh run watch <id>` on one run; each polls every 3 s and the
// set emptied the account's 5,000/hour REST limit. Two measures: one watch per repo and run (a claim stamp, any caller, any session)
// and an interval floor of 30 s (a silent rewrite). Fixtures use placeholder repo names only (example/repo).
//
// Layers: the pure reads in hooks/lib/poll-guard.mjs, the deny and the claim in hooks/poll-guard.mjs, the rewrite in hooks/bash-tail.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { waitLoopDeny } from '../hooks/lib/busy-loop.mjs';
import {
  ghWatchTargets, ghWatchTtlMs, ghWatchKey, ghWatchFresh, ghWatchIntervalRewrite, ghWatchDenyText, ghWatchMode,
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
    'node scripts/pr-wait.mjs --run 5', 'node pr-wait.mjs 81 && gh run watch 5', 'ls', '',
  ]) assert.deepEqual(ghWatchTargets(c), [], c);
  assert.equal(ghWatchTargets('gh run watch $RUN_ID')[0].id, null, 'a shell variable is no id: no dedupe on it');
  assert.equal(ghWatchTargets('gh run watch "$(gh run list -q .[0].databaseId)"')[0].id, null);
});

test('the claim key, the TTL and the mode', () => {
  const [a] = ghWatchTargets('gh run watch 12 -R Example/Repo');
  assert.equal(ghWatchKey(a, '/x'), 'gh-watch-example/repo-12');
  assert.equal(ghWatchKey({ id: null }, '/x'), null);
  assert.equal(ghWatchTtlMs('gh run watch 1'), GH_WATCH_DEFAULT_TTL_MS);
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
    assert.match(k1, /^gh-watch-main-repo-[0-9a-f]{8}-5$/);
    assert.equal(ghWatchKey(t, join(dir, 'nowhere')), 'gh-watch-_-5');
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
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a1', session: 's1' }), at(0))), false, 'the first watch passes');
    const second = poll(dir, call(cmd, { agent: 'a2', session: 's2' }), at(5));
    assert.equal(denied(second), true, 'another agent, another session');
    assert.match(reason(second), /another task is already watching this run \(started 21:11 UTC\)/);
    assert.match(reason(second), /pr-wait\.mjs" --run 9001 --repo example\/repo/);
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a1', session: 's1', background: true }), at(10))), true, 'a background repeat');
    assert.equal(denied(poll(dir, call('gh run watch 9002 -R example/repo', { agent: 'a5', session: 's5' }), at(11))), false, 'a different run');
    assert.equal(denied(poll(dir, call('gh run watch 9001 -R example/other', { agent: 'a6', session: 's6' }), at(12))), false, 'the same id in another repo');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a3', session: 's3' }), at(599))), true, 'still inside the 10 minutes');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a3', session: 's3' }), at(601))), false, 'after the TTL it passes');
    assert.equal(denied(poll(dir, call(cmd, { agent: 'a4', session: 's4' }), at(610))), true, 'and that pass is the new claim');
  } finally { cleanup(); }
});

test('the TTL is the command\'s timeout N', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cmd = 'timeout 60 gh run watch 9003 -R example/repo';
    assert.equal(denied(poll(dir, call(cmd), at(0))), false);
    assert.equal(denied(poll(dir, call(cmd), at(59))), true);
    assert.equal(denied(poll(dir, call(cmd), at(61))), false);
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
    assert.equal(denied(poll(dir, call('gh pr checks 82 --watch', { agent: 'a2' }), at(3))), false, 'another PR');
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
    // and the same run again is the dedupe's deny, logged as a gh-watch row and a denials row
    const c = both(call('gh run watch 9006 -R example/repo', { agent: 'w2' }), 130);
    assert.equal(denied(c.poll), true);
    assert.match(reason(c.poll), /another task is already watching this run/);
    assert.deepEqual(watchRows(dir).filter((r) => r.action === 'deny').map((r) => r.agent_id), ['w2']);
    assert.ok(tel(dir, 'denials.jsonl').some((d) => d.guard === 'gh-watch' && d.outcome === 'deny' && !/9006/.test(d.detail)));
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
        { agent: i % 4 === 0 ? null : 'w' + (i % 4), session: 's' + (i % 2), background: i % 2 === 1 });
      out.push(denied(poll(dir, p, at(i * 30))));
    }
    assert.equal(out.filter((d) => !d).length, 1);
    assert.equal(out.filter((d) => d).length, 12);
    assert.equal(out[0], false);
    assert.equal(watchRows(dir).filter((r) => r.action === 'deny').length, 12);
    assert.equal(tel(dir, 'denials.jsonl').filter((d) => d.guard === 'gh-watch').length, 12);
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
