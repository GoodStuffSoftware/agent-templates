// 0.31.85: who is told about a release-watch flag or hold, once, and the withdrawal when it is resolved (hooks/lib/release-watch-state.mjs).
// Every test runs in a temp home (state dir, Claude config dir).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, utimesSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import './isolate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const iso = (t) => new Date(t).toISOString();
const flag = [{ name: 'spawn-rewrites', value: 3.6, detail: 'x' }];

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
  assert.match(l, /release-watch flag spawn-rewrites \(release 9\) was closed at .* by the operator \(ack\)/);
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
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 6000 }), null, 's1 was told the flag was resolved above and, shown once per session, was not shown it again');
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

// ---- once per session (item 3) ----
const lineFor = (sid, at, extra = {}) => { const l = S.flagLine({ at, sessionId: sid, ...extra }); if (l) S.noteShown(sid, at); return l; };

test('once: a session is shown the flag once, the next prompts get nothing, another session still gets it', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.match(lineFor('a', T + 1000), /RELEASE WATCH 9/);
  assert.equal(lineFor('a', T + 2000), null);
  assert.equal(lineFor('a', T + 3000), null);
  assert.match(lineFor('b', T + 4000), /RELEASE WATCH 9/);
  assert.match(S.flagLine({ at: T + 5000 }), /RELEASE WATCH 9/, 'no session id (status): always the text');
});

test('once: an event turn is never shown the flag and does not use up the showing', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(lineFor('a', T + 1000, { eventTurn: true }), null);
  assert.equal(S.readFlag().shownTo.a, undefined);
  assert.match(lineFor('a', T + 2000), /RELEASE WATCH 9/, 'the next typed prompt gets it');
});

test('once: isEventTurn reads the payload origin first, then the automated markers', () => {
  assert.equal(S.isEventTurn('hello', { kind: 'human' }), false);
  assert.equal(S.isEventTurn('<system-reminder>x', { kind: 'human' }), false, 'a typed prompt is never an event');
  assert.equal(S.isEventTurn('hello', { kind: 'task-notification' }), true);
  assert.equal(S.isEventTurn('<task-notification>done</task-notification>'), true);
  assert.equal(S.isEventTurn('[ok] looks fine'), false);
});

test('once: one reminder after 12 hours, then never again; a renotify starts over', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.match(lineFor('a', T + 1000), /RELEASE WATCH 9 check/);
  assert.equal(lineFor('a', T + 11 * HOUR), null, 'before 12 h');
  assert.match(lineFor('a', T + 13 * HOUR), /reminder: the flag/, 'one reminder');
  assert.equal(lineFor('a', T + 14 * HOUR), null);
  assert.equal(lineFor('a', T + 40 * HOUR), null, 'never a second');
  S.openFlag({ version: '9', flags: [...flag, { name: 'worker-bash-fail', value: 9 }], at: T + 41 * HOUR });
  assert.match(lineFor('a', T + 41 * HOUR + 1000), /RELEASE WATCH 9 check/, 'a new flag name restarts the countdown and shows again');
});

for (const scope of ['all', 'releases']) {
  test(`once: hold scope ${scope}: shown once, not on an event turn, one reminder after 12 hours, another session still gets it`, () => {
    process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = scope;
    S.openFlag({ version: '9', flags: holdFlag, at: T });
    S.noteShown('seed', T);
    assert.ok(S.maybeHold({ holdMinutes: 30, at: T + HOUR }));
    assert.match(S.flagLine({ at: T + HOUR, sessionId: 'h1' }), /RELEASE HOLD since/);
    assert.equal(S.flagLine({ at: T + HOUR + 1000, sessionId: 'h1' }), null, 'once');
    assert.equal(S.flagLine({ at: T + HOUR + 2000, sessionId: 'h1', eventTurn: true }), null, 'event turn');
    assert.match(S.flagLine({ at: T + 14 * HOUR, sessionId: 'h1' }), /RELEASE HOLD reminder/, 'reminder');
    assert.equal(S.flagLine({ at: T + 15 * HOUR, sessionId: 'h1' }), null, 'one reminder');
    assert.match(S.flagLine({ at: T + 15 * HOUR, sessionId: 'h2' }), /RELEASE HOLD since/, 'another session');
  });
}

test('once: a lead dismissal during a hold shows the hold notice once more, with the new sentence', () => {
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'all';
  S.openFlag({ version: '9', flags: holdFlag, at: T });
  S.noteShown('seed', T);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + HOUR }));
  assert.match(S.flagLine({ at: T + HOUR, sessionId: 'h1' }), /RELEASE HOLD since/);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the worker bash failures are the designed drain', at: T + HOUR + 5000 }).ok);
  const again = S.flagLine({ at: T + HOUR + 6000, sessionId: 'h1' });
  assert.match(again, /found it a false alarm/);
  assert.equal(S.flagLine({ at: T + HOUR + 7000, sessionId: 'h1' }), null, 'only once more');
});

test('hook: a prompt turn shows the flag once; a task-notification turn never shows it', () => {
  S.openFlag({ version: '9', flags: flag, at: Date.now() });
  const ev = runHook('runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: 'e1', prompt: 'plain text with no marker', origin: { kind: 'task-notification' }, cwd: tmp });
  assert.doesNotMatch(ev.stdout, /RELEASE WATCH/);
  assert.match(prompt('e1', 'hello').stdout, /RELEASE WATCH 9/);
  assert.doesNotMatch(prompt('e1', 'hello again').stdout, /RELEASE WATCH/);
});

// ---- ack from any session (item 4) ----
test('ack: a session shown the flag keeps the broad matcher ("noted" acks)', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.match(show('s1', T + 1000), /RELEASE WATCH 9/);
  S.noteCandidate({ sessionId: 's1', transcriptPath: 'fake', prompt: 'noted', at: T + 60e3 });
  assert.ok(S.confirmCandidates({ at: T + 61e3, readTail: () => [humanRec(T + 60e3, 'noted')] }), 'noted acks in the session that was shown the flag');
  assert.ok(S.readFlag().ackedAt);
});

test('ack: a session never shown the flag does not ack on ordinary words', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  for (const text of ['noted', 'looks good', 'keep it', 'no rollback', "it's fine", 'ok thanks', 'ack?', 'ack and then delete the old branches', 'why did it ack', 'ok']) {
    assert.equal(S.noteCandidate({ sessionId: 'other', transcriptPath: 'fake', prompt: text, at: T + 60e3 }), false, `"${text}" must not ack from an unrelated session`);
    assert.equal(S.noteCandidate({ sessionId: 'other', transcriptPath: 'fake', prompt: text, payloadOrigin: { kind: 'human' }, at: T + 60e3 }), false, `"${text}" typed by a human in an unrelated session still does not ack`);
  }
  assert.deepEqual(S.readFlag().candidates || [], []);
  assert.ok(!S.readFlag().ackedAt);
});

test('ack: a session never shown the flag acks on an explicit "ack" first sentence (human payload or confirmed transcript)', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  for (const text of ['ack', 'Ack.', 'ok, ack please', 'yes ack the flag', 'ack v0.31.85', 'ack release thanks', 'ack. what is next']) {
    assert.equal(S.isExplicitAckStart(text), true, text);
  }
  assert.equal(S.noteCandidate({ sessionId: 'other', transcriptPath: 'fake', prompt: 'ok, ack the flag please', at: T + 60e3 }), true, 'recorded as a candidate');
  assert.ok(!S.readFlag().ackedAt, 'not yet: the transcript must confirm a human typed it');
  assert.ok(S.confirmCandidates({ at: T + 61e3, readTail: () => [humanRec(T + 60e3, 'ok, ack the flag please')] }));
  assert.ok(S.readFlag().ackedAt);
});

test('ack: an explicit ack with a human payload origin from an unrelated session answers at once', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(S.noteCandidate({ sessionId: 'other', transcriptPath: 'fake', prompt: 'ack', payloadOrigin: { kind: 'human' }, at: T + 61e3 }), true);
  assert.ok(S.readFlag().ackedAt);
});

test('ack: with no human record in the transcript an explicit ack from an unrelated session is rejected', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  assert.equal(S.noteCandidate({ sessionId: 'other', transcriptPath: 'fake', prompt: 'ack', at: T + 60e3 }), true);
  assert.equal(S.confirmCandidates({ at: T + 61e3, readTail: () => [] }), null);
  assert.ok(!S.readFlag().ackedAt);
});

// ---- review fixes (0.31.85) ----
const noticesJson = () => JSON.parse(readFileSync(file('release-watch-notices.json'), 'utf8'));
const hold = (at = T + HOUR) => { S.noteShown('seed', T); assert.ok(S.maybeHold({ holdMinutes: 30, at })); };

test('owner: an event turn does not refresh the owner-seen stamp, a typed turn does', () => {
  const own = mkRepo('dev-plugin', 'agent-companion');
  S.noteOwnerSeen('owner', own, T);
  S.flagLine({ at: T + 10 * 60e3, sessionId: 'owner', cwd: own, eventTurn: true });
  assert.equal(noticesJson().ownerSeen.owner, iso(T), 'an event turn leaves the stamp alone');
  S.flagLine({ at: T + 20 * 60e3, sessionId: 'owner', cwd: own });
  assert.equal(noticesJson().ownerSeen.owner, iso(T + 20 * 60e3), 'a typed turn stamps it');
});

test('owner: the idle fallback still fires when the owner session only receives event turns', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteOwnerSeen('owner', own, T + 1000);
  for (let m = 1; m <= 200; m += 1) S.flagLine({ at: T + m * 60e3, sessionId: 'owner', cwd: own, eventTurn: true }); // 3 h 20 min of timers and worker results
  assert.match(showAt('o1', other, T + 3.1 * HOUR), /RELEASE WATCH 9/, 'the owner was last at the keyboard over 2 h ago');
});

test('withdrawal: an unreadable flag file is unknown, not resolved: nothing is said or marked, and the line comes once it can be read', () => {
  S.openFlag({ version: '9', flags: flag, at: T });
  show('s1', T + 1000);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain', at: T + 5000 }).ok);
  const good = readFileSync(file('release-watch-flag.json'), 'utf8');
  writeFileSync(file('release-watch-flag.json'), '{ "openedAt": "half written');
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + 6000 }), null);
  assert.equal(noticesJson().records[0].withdrawn.s1, undefined, 'not marked withdrawn');
  writeFileSync(file('release-watch-flag.json'), good);
  assert.match(S.withdrawalLine({ sessionId: 's1', at: T + 7000 }), /dismissed/);
});

test('withdrawal: an unreadable hold file is unknown, not lifted; a missing one is lifted', () => {
  S.openFlag({ version: '9', flags: holdFlag, at: T });
  hold();
  assert.match(S.flagLine({ at: T + HOUR, sessionId: 's1' }), /RELEASE HOLD since/);
  const good = readFileSync(file('release-hold.json'), 'utf8');
  writeFileSync(file('release-hold.json'), 'not json {');
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 1000 }), null);
  assert.equal(noticesJson().records.find((r) => r.kind === 'hold').withdrawn.s1, undefined, 'not marked withdrawn');
  writeFileSync(file('release-hold.json'), good);
  assert.equal(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 2000 }), null, 'readable and still active');
  unlinkSync(file('release-hold.json'));
  assert.match(S.withdrawalLine({ sessionId: 's1', at: T + HOUR + 3000 }), /post-release hold \(since .*\) was lifted/);
});

test('withdrawal: dismissing the flag during a hold withdraws only the flag ask, the hold stays on and its notice stands', () => {
  S.openFlag({ version: '9', flags: holdFlag, at: T });
  assert.match(lineFor('a', T + 1000), /RELEASE WATCH 9/);
  hold();
  const d = S.dismissFlag({ cause: 'designed', reason: 'the bash failures are the designed drain here', at: T + HOUR + 1000 });
  assert.ok(d.ok && d.duringHold);
  assert.ok(S.isHoldActive(), 'the hold stays');
  const l = S.withdrawalLine({ sessionId: 'a', at: T + HOUR + 2000 });
  assert.match(l, /release-watch flag worker-bash-fail .* was closed/);
  assert.doesNotMatch(l, /"clear hold"\)/, 'no instruction to drop the clear-hold ask');
  assert.match(l, /post-release hold that is still on/);
  assert.match(l, /only the operator's "clear hold" lifts it/);
  assert.match(S.flagLine({ at: T + HOUR + 3000, sessionId: 'a' }), /RELEASE HOLD since/, 'the hold notice still shows');
});

test('owner: a fallback claim confers ownership for its own flag only, not for the next flag or hold', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteOwnerSeen('owner', own, T + 1000);
  const key1 = S.readFlag().openedAt;
  assert.match(showAt('o1', other, T + 3.1 * HOUR), /RELEASE WATCH 9/, 'o1 claims the first flag');
  assert.equal(S.isOwnerSession({ sessionId: 'o1', cwd: other, claim: `flag:${key1}` }), true);
  assert.equal(S.isOwnerSession({ sessionId: 'o1', cwd: other }), false, 'no claim named: not an owner');
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain', at: T + 4 * HOUR }).ok);
  S.openFlag({ version: '9', flags: holdFlag, at: T + 5 * HOUR });
  const key2 = S.readFlag().openedAt;
  assert.notEqual(key2, key1);
  assert.equal(S.isOwnerSession({ sessionId: 'o1', cwd: other, claim: `flag:${key2}` }), false, 'the earlier claim does not carry over');
  assert.match(showAt('o2', other, T + 9 * HOUR), /RELEASE WATCH 9/, 'o2 claims the next flag');
  assert.equal(showAt('o1', other, T + 9.1 * HOUR), null, 'o1 is not told the next flag');
});

test('owner: an earlier claimant gets the non-owner guard text for a later hold', () => {
  const own = mkRepo('dev-plugin', 'agent-companion'); const other = mkRepo('other-app', null);
  S.openFlag({ version: '9', flags: flag, at: T });
  S.noteOwnerSeen('owner', own, T + 1000);
  assert.match(showAt('o1', other, T + 3.1 * HOUR), /RELEASE WATCH 9/);
  assert.ok(S.dismissFlag({ cause: 'designed', reason: 'the queue clears are the designed drain', at: T + 4 * HOUR }).ok);
  S.openFlag({ version: '9', flags: holdFlag, at: T + 5 * HOUR });
  S.noteShown('seed', T + 5 * HOUR);
  assert.ok(S.maybeHold({ holdMinutes: 30, at: T + 6 * HOUR }));
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE = 'all';
  const msg = S.holdDenyMessage('starting a new agent', { session_id: 'o1', cwd: other });
  assert.match(msg, /nothing for you to relay or ask the operator/);
  assert.doesNotMatch(msg, /Tell the operator|clear hold/);
});
