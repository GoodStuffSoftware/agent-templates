// 0.31.85: who is told about a release-watch flag or hold, once, and the withdrawal when it is resolved (hooks/lib/release-watch-state.mjs).
// Every test runs in a temp home (state dir, Claude config dir).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import './isolate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const iso = (t) => new Date(t).toISOString();
const flag = [{ name: 'queue-clears', value: 3.6, detail: 'x' }];

let tmp; let state; let claude;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rn-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk');
  delete process.env.AGENT_COMPANION_FAKE_NOW; delete process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OWNER_PROJECT;
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'releases';
});

const S = await import('../hooks/lib/release-watch-state.mjs');
const file = (n) => join(state, 'state', n);
const humanRec = (at, prompt) => JSON.stringify({ type: 'user', origin: { kind: 'human' }, timestamp: iso(at), message: { content: prompt } });
// The flag is shown to the session (as the hook does), then the operator's typed prompt is confirmed.
const ackFrom = (session, at) => {
  S.noteCandidate({ sessionId: session, transcriptPath: 'fake', prompt: 'ack', at });
  return S.confirmCandidates({ at: at + 1000, readTail: () => [humanRec(at, 'ack')] });
};
const show = (sid, at) => { const l = S.flagLine({ at, sessionId: sid }); S.noteShown(sid, at); return l; };

test('withdrawal: after an operator ack every other session shown the flag gets one line, the typing session none', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.match(show('s1', T + 1000), /RELEASE WATCH 9/);
  assert.match(show('s2', T + 2000), /RELEASE WATCH 9/);
  assert.equal(S.withdrawalLine({ sessionId: 's2', at: T + 3000 }), null, 'nothing resolved yet');
  assert.ok(ackFrom('s1', T + 60e3));
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 70e3 }), null, 'the session that typed the ack knows');
  const l = S.withdrawalLine({ sessionId: 's2', at: T + 80e3 });
  assert.match(l, /release-watch flag queue-clears \(release 9\) was closed at .* by the operator \(ack\)/);
  assert.match(l, /drop any pending ask to the operator about it \("ack", "clear hold"\)/);
  assert.match(l, /recap and your next-step box/);
  assert.match(l, /do not relay it again/);
  assert.equal(S.withdrawalLine({ sessionId: 's2', at: T + 90e3 }), null, 'exactly once');
  assert.equal(S.withdrawalLine({ sessionId: 's3', at: T + 90e3 }), null, 'a session never shown it gets no line');
});

test('withdrawal: a lead dismissal and a lead false verdict resolve it, a real verdict does not', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  show('s1', T + 1000);
  assert.ok(S.recordVerdict({ verdict: 'real', cause: 'the guard really failed here', at: T + 5000 }).ok);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 6000 }), null, 'real: still the operator\'s');
  assert.ok(S.recordVerdict({ verdict: 'false', cause: 'counted twice by the check', at: T + 7000 }).ok);
  assert.match(S.withdrawalLine({ sessionId: 's1', at: T + 8000 }), /judged a false alarm/);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 9000 }), null);
  // a dismissal
  S.openFlag({ version: '9', flags: flag, at: T + HOUR });
  show('s1', T + HOUR + 1000); show('s2', T + HOUR + 2000);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain', at: T + HOUR + 5000 }).ok);
  const l = S.withdrawalLine({ sessionId: 's2', at: T + HOUR + 6000 });
  assert.match(l, /by a lead \(dismissed\)/);
  assert.match(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 6000 }), /by a lead \(dismissed\)/);
});

test('withdrawal: a reopened flag is not resolved, and a new showing is withdrawn again', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  show('s1', T + 1000);
  assert.ok(S.dismissFlag({ cause: 'miscount', reason: 'the check counted two spawns twice', at: T + 5000 }).ok);
  assert.ok(S.reopenFlag({ at: T + 6000 }));
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 7000 }), null, 'open again: nothing to withdraw');
  assert.match(show('s1', T + 8000), /RELEASE WATCH 9/);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain', at: T + 9000 }).ok);
  assert.match(S.withdrawalLine({ sessionId: 's1', at: T + 10000 }), /dismissed/);
});

test('withdrawal: a hold of the default scope (releases) is withdrawn after the lift, once, by the operator', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteShown('s0', T);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + HOUR }));
  assert.match(S.flagLine({ at: T + HOUR + 1000, sessionId: 's1' }), /RELEASE HOLD/);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 2000 }), null, 'still held');
  S.clear({ by: 'prompt', at: T + 2 * HOUR });
  const l = S.withdrawalLine({ sessionId: 's1', at: T + 2 * HOUR + 1000 });
  assert.match(l, /post-release hold \(since .*\) was lifted at .* by the operator/);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 2 * HOUR + 2000 }), null);
});

test('withdrawal: records are written only by showings; an old state without the file works', () => {
  assert.equal(existsSync(file('release-watch-notices.json')), false);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T }), null);
  const n = JSON.parse(readFileSync(file('release-watch-notices.json'), 'utf8'));
  assert.equal(n.v, 1); assert.equal(n.firstRunAt, iso(T)); assert.deepEqual(n.records, []);
  writeFileSync(file('release-watch-notices.json'), '{"v":1,"records":"bad","firstRunAt":null}');
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T }), null, 'a damaged file never throws');
});

// ---- the legacy sweep ----
const transcript = (name, startAt) => { const p = join(tmp, name); writeFileSync(p, JSON.stringify({ type: 'user', timestamp: iso(startAt), message: { content: 'hi' } }) + '\n'); return p; };

test('legacy sweep: an old session gets one line after a resolution while nothing is open; none while a flag or hold is open', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteShown('x', T);
  const old = transcript('old.jsonl', T - 5 * HOUR);
  assert.equal(S.withdrawalLine({ sessionId: 'old', transcriptPath: old, at: T + 1000 }), null, 'first run stamps the window');
  assert.equal(S.withdrawalLine({ sessionId: 'old', transcriptPath: old, at: T + 2000 }), null, 'an open flag: nothing');
  assert.ok(ackFrom('x', T + 60e3));
  const l = S.withdrawalLine({ sessionId: 'old', transcriptPath: old, at: T + 2 * HOUR });
  assert.match(l, /nothing is open now \(no hold, no open flag\)/);
  assert.match(l, /"ack" or "clear hold"/);
  assert.equal(S.withdrawalLine({ sessionId: 'old', transcriptPath: old, at: T + 3 * HOUR }), null, 'once');
  const fresh = transcript('fresh.jsonl', T + 2.5 * HOUR);
  assert.equal(S.withdrawalLine({ sessionId: 'fresh', transcriptPath: fresh, at: T + 3 * HOUR }), null, 'started after the resolution: nothing to drop');
});

test('legacy sweep: not marked while a hold is open, stops after release_watch_withdraw_legacy_hours', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteShown('x', T);
  assert.ok(ackFrom('x', T + 60e3));
  S.openFlag({ version: '9', flags: [{ name: 'worker-bash-fail', value: 9 }], at: T + HOUR });
  S.noteShown('x', T + HOUR);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + 2 * HOUR }));
  const old = transcript('old2.jsonl', T - 5 * HOUR);
  assert.equal(S.withdrawalLine({ sessionId: 'o2', transcriptPath: old, at: T + 2 * HOUR + 1000 }), null);
  S.clear({ by: 'prompt', at: T + 3 * HOUR });
  assert.match(S.withdrawalLine({ sessionId: 'o2', transcriptPath: old, at: T + 3 * HOUR + 1000 }), /nothing is open now/, 'it was not marked while the hold was on');
  assert.equal(S.withdrawalLine({ sessionId: 'o3', transcriptPath: old, at: T + 80 * HOUR }), null, 'past 72 h of this version');
});

// ---- the hooks ----
const hookEnv = () => ({ ...process.env, AGENT_COMPANION_FAKE_NOW: '', CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE: 'releases', CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OWNER_PROJECT: '*', AC_ATTENDED: '1', CLAUDE_CODE_SESSION_ATTENDED: '1' });
const runHook = (name, payload) => spawnSync(process.execPath, [join(ROOT, 'hooks', name)], { input: JSON.stringify(payload), env: hookEnv(), encoding: 'utf8', windowsHide: true, cwd: tmp });
const prompt = (sid, text, extra = {}) => runHook('runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: text, cwd: tmp, origin: { kind: 'human' }, ...extra });

test('hook: the withdrawal line reaches the session on a task-notification turn too, once', () => {
  S.openFlag({ version: '9', flags: flag, at: Date.now() });
  assert.match(prompt('s1', 'hello').stdout, /RELEASE WATCH 9/);
  assert.match(prompt('s2', 'hello').stdout, /RELEASE WATCH 9/);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain' }).ok);
  const ev = runHook('runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: '<task-notification>done</task-notification>', cwd: tmp });
  assert.match(ev.stdout, /drop any pending ask to the operator/);
  assert.doesNotMatch(prompt('s1', 'next').stdout, /drop any pending ask/);
  assert.match(runHook('scout-surface.mjs', { hook_event_name: 'SessionStart', session_id: 's2', source: 'resume', cwd: tmp }).stdout, /drop any pending ask to the operator/);
});

// ---- one owner (item 2) ----
const mkRepo = (name, plugin) => {
  const d = join(tmp, name); mkdirSync(join(d, '.git'), { recursive: true });
  if (plugin) { mkdirSync(join(d, 'plugins', 'x', '.claude-plugin'), { recursive: true }); writeFileSync(join(d, 'plugins', 'x', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: plugin })); }
  mkdirSync(join(d, 'src'), { recursive: true });
  return join(d, 'src');
};
const showAt = (sid, cwd, at) => { const l = S.flagLine({ at, sessionId: sid, cwd }); if (l) S.noteShown(sid, at); return l; };
const holdFlag = [{ name: 'worker-bash-fail', value: 9 }];

test('owner: only a session whose git root holds this plugin is told; others get nothing', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', 'something-else');
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(showAt('lead-x', other, T + 1000), null, 'another project');
  assert.match(showAt('lead-own', own, T + 2000), /RELEASE WATCH 9/, 'the plugin project (found from a subfolder)');
  assert.equal(S.isOwnerProject(undefined), true, 'unknown folder fails open');
});

test('owner: the option overrides detection (*, folder name, path prefix)', () => {
  const other = mkRepo('other-app', null);
  const set = (v) => { process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OWNER_PROJECT = v; };
  assert.equal(S.isOwnerProject(other), false);
  set('*'); assert.equal(S.isOwnerProject(other), true);
  set('other-app'); assert.equal(S.isOwnerProject(other), true, 'git root folder name');
  set('nope; elsewhere'); assert.equal(S.isOwnerProject(other), false, 'set => overrides detection');
  set(join(tmp, 'other-app').replace(/\\/g, '/')); assert.equal(S.isOwnerProject(other), true, 'path prefix');
  const own = mkRepo('dev-plugin', 'agent-companion');
  set('other-app'); assert.equal(S.isOwnerProject(own), false, 'the option wins over detection');
});

test('owner: a live installer session counts as owner', () => {
  const other = mkRepo('other-app', null);
  const tp = join(tmp, 'inst.jsonl'); writeFileSync(tp, '{}\n');
  S.openFlag({ version: '9', T, flags: flag, at: T });
  writeFileSync(join(state, 'state', 'release-watch-run.json'), JSON.stringify({ releases: [{ T }] }));
  assert.ok(S.noteInstaller('inst', tp, T + 60e3));
  utimesSync(tp, new Date(T + 60e3), new Date(T + 60e3));
  assert.match(showAt('inst', other, T + 120e3), /RELEASE WATCH 9/);
});

test('owner: after the owners were idle 2 h exactly one other session is told (fallback), never a second', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(showAt('o1', other, T + 1000), null);
  S.noteOwnerSeen('owner', own, T + 1000);
  assert.equal(showAt('o1', other, T + 1.5 * HOUR), null, 'the owner was seen 1.5 h ago');
  assert.match(showAt('o1', other, T + 3.1 * HOUR), /RELEASE WATCH 9/, 'idle > 2 h: first claimant');
  assert.equal(showAt('o2', other, T + 3.2 * HOUR), null, 'a second session is never told');
  assert.equal(showAt('o3', other, T + 9 * HOUR), null);
});

test('owner: a hold notice is owner-only too', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: holdFlag, at: T });
  S.noteShown('seed', T);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + HOUR }));
  assert.equal(S.flagLine({ at: T + HOUR, sessionId: 'x', cwd: other }), null);
  assert.match(S.flagLine({ at: T + HOUR, sessionId: 'y', cwd: own }), /RELEASE HOLD since/);
});

test('owner: the guard text for a non-owner session has no relay text, the owner keeps it', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: holdFlag, at: T });
  S.noteShown('seed', T);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + HOUR }));
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'all';
  const non = S.holdDenyMessage('starting a new agent', { session_id: 'x', cwd: other });
  assert.match(non, /post-release hold is on since/);
  assert.match(non, /nothing for you to relay or ask the operator/);
  assert.doesNotMatch(non, /Tell the operator|clear hold/);
  assert.match(S.holdDenyMessage('starting a new agent', { session_id: 'y', cwd: own }), /Tell the operator at once/);
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'releases';
  const cmd = 'claude plugin install agent-companion@agent-templates';
  const d = S.releaseActionDeny(cmd, undefined, { cwd: other, sessionId: 'x', shell: 'bash' });
  assert.match(d, /post-release hold is on since/); assert.doesNotMatch(d, /Tell the operator|clear hold/);
  assert.match(S.releaseActionDeny(cmd, undefined, { cwd: own, sessionId: 'y', shell: 'bash' }), /Tell the operator at once/);
});

test('owner: state files from before this version (no notices file) still work', () => {
  const own = mkRepo('dev-plugin', 'agent-companion');
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(existsSync(file('release-watch-notices.json')), false);
  assert.match(showAt('s', own, T + 1000), /RELEASE WATCH 9/);
});
