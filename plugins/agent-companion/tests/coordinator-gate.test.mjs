// Coordinator message gate: hooks/coordinator-gate.mjs, hooks/lib/coordinator-gate.mjs and the
// session-start rule 'child-coordinator-messages'. Synthetic fixtures only: an invented session folder in
// the shape of the desktop app's records, and invented messages (projects and text are made up).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import {
  tagOf, TAGS, DENY_REASON, WARN_NOTE, modeFrom, sessionRecord, parentOf, resolveTargetSession, sessionForAddress, STANDING_RULE_TEXT,
  lookupRecord, recordFiles, LOOKUP_BUDGET,
} from '../hooks/lib/coordinator-gate.mjs';
import { hooksConfig } from './lib/registrations.mjs';
import { stateFile } from '../hooks/lib/context.mjs';

const COORD = 'local_orchard-coord-0001'; // the coordinator
const CHILD = 'local_orchard-child-0002'; // started by COORD
const CHILD_CLI = 'cli-child-0001';
const PEER = 'local_orchard-peer-0003'; // another child of COORD
const COORD_CLI = 'cli-coord-0001';
const PIPE = 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-orchard-coord';
const PEER_PIPE = 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-orchard-peer';
const HOOK = 'hooks/coordinator-gate.mjs';

// The shipped default is off; most tests here cover the refusing mode, so the world sets block. `{ block: false }` sets warn.
function world(extraEnv = {}, { block = true } = {}) {
  const fx = makeFixture();
  const sessions = join(fx.dir, 'code-sessions', 'acct', 'org');
  mkdirSync(sessions, { recursive: true });
  const env = {
    CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
    AGENT_COMPANION_CODE_SESSIONS_DIR: join(fx.dir, 'code-sessions'),
    CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: block ? 'block' : 'warn',
    ...extraEnv,
  };
  const record = (local, cli, spawnedFrom, more = {}) => writeFileSync(join(sessions, `${local}.json`), JSON.stringify({
    sessionId: local, cliSessionId: cli, title: 'invented', ...(spawnedFrom ? { spawnedFrom: { sessionId: spawnedFrom, taskId: 'task_1' } } : {}), ...more,
  }));
  record(COORD, COORD_CLI, null, { title: 'Orchard planner' });
  record(CHILD, CHILD_CLI, COORD);
  record(PEER, 'cli-peer-0001', COORD);
  // The child's transcript: the coordinator's message carries the reply address and its session id.
  const transcript = join(fx.dir, 'child.jsonl');
  const incoming = (from, session) => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: `Another Claude session sent a message:\n<cross-session-message from="${from}" from-session="${session}" from-name="Orchard planner" from-mode="bypass">\nStart on the tile renderer.\n</cross-session-message>` },
  });
  writeFileSync(transcript, `${incoming(PIPE, COORD)}\n${incoming(PEER_PIPE, PEER)}\n`);
  const send = (payload, e = {}) => runHook(HOOK, {
    session_id: CHILD_CLI, transcript_path: transcript, tool_name: 'SendMessage', ...payload,
  }, { env: { ...env, ...e } });
  const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'coordinator-messages.jsonl'));
  return { fx, env, sessions, record, transcript, send, rows };
}

// ---- the tag check --------------------------------------------------------------------------------------

test('tagOf: each of the seven tags passes, whatever the case, leading space or bold around it', () => {
  assert.deepEqual([...TAGS], ['QUESTION', 'BLOCKED', 'DONE', 'CHANGE', 'FINDING', 'ANSWER', 'CLOUD-TEST']);
  const sha = 'a'.repeat(40);
  const tail = (t) => (t === 'CLOUD-TEST' ? ` feat/x ${sha}` : ' body text');
  for (const t of TAGS) {
    assert.equal(tagOf(`${t}:${tail(t)}`), t);
    assert.equal(tagOf(`${t.toLowerCase()}:${tail(t)}`), t);
    assert.equal(tagOf(`   \n  ${t}:${tail(t)}`), t);
    assert.equal(tagOf(`**${t}:**${tail(t)}`), t);
    assert.equal(tagOf(`**${t}**:${tail(t)}`), t);
    assert.equal(tagOf(`__${t[0]}${t.slice(1).toLowerCase()}__:${tail(t)}`), t);
  }
});

test('tagOf: a capitalised tag as a whole word passes with or without the colon, with a short qualifier', () => {
  for (const [m, t] of [['ANSWER (item 4): yes', 'ANSWER'], ['DONE all merged', 'DONE'], ['FINDING - the queue stalls', 'FINDING'], ['**BLOCKED** on the token', 'BLOCKED'],
    ['QUESTION', 'QUESTION'], ['CHANGE (scope): drop the ledger leg', 'CHANGE']]) assert.equal(tagOf(m), t, m);
  for (const m of ['Answered your question', 'DONENESS', 'I am done', 'done all merged', 'DONE-ISH', 'The ANSWER is yes', 'CLOUD-TEST feat/x ' + 'a'.repeat(40), '']) assert.equal(tagOf(m), null, m);
});

test('hook: with warn set, an untagged message is sent with a note naming the tags, and a loosely tagged one passes silently', () => {
  const w = world({}, { block: false });
  try {
    const r = w.send({ tool_input: { to: COORD, message: 'Slice 2 is built, starting slice 3.' } });
    assert.equal(decisionOf(r.json), 'proceed');
    assert.equal(r.json.hookSpecificOutput.additionalContext, WARN_NOTE);
    assert.equal(w.send({ tool_input: { to: COORD, message: 'ANSWER (item 4): yes' } }).stdout.trim(), '');
    assert.deepEqual(w.rows().map((x) => [x.mode, x.decision, x.tag]), [['warn', 'warn', null], ['warn', 'allow', 'ANSWER']]);
  } finally { w.fx.cleanup(); }
});

test('tagOf: CLOUD-TEST needs the shape <branch> <40-hex>[ <suite>]; anything else carries no tag', () => {
  const sha = 'a'.repeat(40);
  assert.equal(tagOf(`CLOUD-TEST: feat/x ${sha}`), 'CLOUD-TEST');
  assert.equal(tagOf(`cloud-test: feat/x ${sha} client-vitest`), 'CLOUD-TEST');
  assert.equal(tagOf(`CLOUD-TEST: feat/x ${sha}\nwaiting for the result`), 'CLOUD-TEST');
  for (const m of ['CLOUD-TEST: done, thanks', 'CLOUD-TEST:', `CLOUD-TEST: feat/x ${'a'.repeat(39)}`, `CLOUD-TEST: feat/x ${'g'.repeat(40)}`,
    `CLOUD-TEST: ${sha}`, `CLOUD-TEST: feat/x ${sha} two words`, `CLOUD-TEST: feat/x ${sha}0`]) assert.equal(tagOf(m), null, m);
  assert.match(DENY_REASON, /CLOUD-TEST: <branch> <40-hex sha> \[suite\]/);
});

test('tagOf: status, a tag mid-message, a tag in lower case without a colon and non-strings carry no tag', () => {
  for (const m of [
    'Slice 2 of the tile renderer is built and tests are green, starting slice 3.',
    'Got it, thanks.',
    'Still working on the atlas packer; about half done.',
    'I am DONE: with the build step but moving on',
    'done with the atlas packer',
    'DONEISH: nearly',
    'QUESTIONS: a plural is not a tag',
    '',
  ]) assert.equal(tagOf(m), null, m);
  assert.equal(tagOf({ type: 'shutdown_response' }), null);
  assert.equal(tagOf(undefined), null);
});

test('modeFrom: block, warn and off; unset is the shipped default off, an unknown value reads as warn', () => {
  assert.equal(modeFrom('block'), 'block');
  assert.equal(modeFrom(' WARN '), 'warn');
  assert.equal(modeFrom('off'), 'off');
  for (const v of ['false', '0', 'No', false, 0]) assert.equal(modeFrom(v), 'off');
  for (const v of ['', undefined, null]) assert.equal(modeFrom(v), 'off');
  for (const v of ['maybe', 1, true]) assert.equal(modeFrom(v), 'warn');
});

// ---- the hook: the gate ---------------------------------------------------------------------------------

test('hook: a tagged message to the coordinator passes, for each tag, and leaves one telemetry row each', () => {
  const w = world();
  try {
    for (const t of TAGS) {
      const r = w.send({ tool_input: { to: COORD, message: `${t}: ${t === 'CLOUD-TEST' ? `feat/x ${'b'.repeat(40)}` : 'the atlas packer result for the orchard demo'}` } });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '', t);
    }
    const rows = w.rows();
    assert.equal(rows.length, TAGS.length);
    assert.deepEqual(rows.map((x) => x.tag), [...TAGS]);
    for (const x of rows) {
      assert.equal(x.decision, 'allow');
      assert.equal(x.mode, 'block');
      assert.equal(x.session_id, CHILD_CLI);
      assert.equal(x.target, 'session-id');
      assert.ok(!JSON.stringify(x).includes('atlas packer'), 'no message text in telemetry');
    }
  } finally { w.fx.cleanup(); }
});

test('hook: an untagged message to the coordinator is denied with the one-line reason', () => {
  const w = world();
  try {
    const r = w.send({ tool_input: { to: COORD, message: 'Slice 2 of the tile renderer is built, tests are green, starting slice 3.' } });
    assert.equal(decisionOf(r.json), 'deny');
    assert.equal(r.json.hookSpecificOutput.permissionDecisionReason, DENY_REASON);
    assert.equal(DENY_REASON.includes('\n'), false);
    const [x] = w.rows();
    assert.deepEqual([x.decision, x.tag, x.mode], ['deny', null, 'block']);
    assert.ok(!JSON.stringify(x).includes('tile renderer'));
  } finally { w.fx.cleanup(); }
});

test('hook: the mcp send_message form is gated the same way (session_id is the target)', () => {
  const w = world();
  try {
    const bad = w.send({ tool_name: 'mcp__ccd_session_mgmt__send_message', tool_input: { session_id: COORD, message: 'ack, continuing' } });
    assert.equal(decisionOf(bad.json), 'deny');
    const ok = w.send({ tool_name: 'mcp__ccd_session_mgmt__send_message', tool_input: { session_id: COORD, message: 'BLOCKED: the preview server will not start' } });
    assert.equal(ok.stdout.trim(), '');
    assert.deepEqual(w.rows().map((x) => [x.tool_name, x.decision]), [
      ['mcp__ccd_session_mgmt__send_message', 'deny'], ['mcp__ccd_session_mgmt__send_message', 'allow'],
    ]);
  } finally { w.fx.cleanup(); }
});

test('hook: hooks.json registers it on both send tools, and the option is declared with default off', () => {
  const hooks = hooksConfig().hooks.PreToolUse;
  const entry = hooks.find((h) => h.hooks.some((x) => x.args.some((a) => a.endsWith('hooks/coordinator-gate.mjs'))));
  assert.ok(entry, 'registered');
  const re = new RegExp(entry.matcher);
  assert.ok(re.test('SendMessage') && re.test('mcp__ccd_session_mgmt__send_message'));
  assert.ok(!re.test('Agent') && !re.test('mcp__ccd_session_mgmt__start_session'));
  const decl = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig.coordinator_message_gate;
  assert.equal(decl.default, 'off');
  assert.match(decl.description, /Shipped default: off, measured on the operator machine/);
});

// ---- target addresses -----------------------------------------------------------------------------------

test('addresses: a local_ id and a uds: reply address both resolve to the coordinator; both forms are gated', () => {
  const w = world();
  try {
    assert.equal(resolveTargetSession(COORD, w.transcript), COORD);
    assert.equal(resolveTargetSession(PIPE, w.transcript), COORD);
    assert.equal(resolveTargetSession(PEER_PIPE, w.transcript), PEER);
    assert.equal(sessionForAddress(PIPE, w.transcript), COORD);
    const viaPipe = w.send({ tool_input: { to: PIPE, message: 'progress: halfway through the atlas packer' } });
    assert.equal(decisionOf(viaPipe.json), 'deny');
    const tagged = w.send({ tool_input: { to: PIPE, message: 'DONE: atlas packer merged' } });
    assert.equal(tagged.stdout.trim(), '');
    assert.deepEqual(w.rows().map((x) => [x.target, x.decision]), [['address', 'deny'], ['address', 'allow']]);
  } finally { w.fx.cleanup(); }
});

test('addresses: the coordinator named by its title is gated; any other name passes', () => {
  const w = world();
  try {
    const status = 'still working on the atlas packer';
    for (const to of ['Orchard planner', '  orchard PLANNER  ', 'Orchard planner [3fa9c1]']) {
      assert.equal(decisionOf(w.send({ tool_input: { to, message: status } }).json), 'deny', to);
    }
    assert.equal(w.send({ tool_input: { to: 'Orchard planner', message: 'FINDING: the atlas is 2x too large' } }).stdout.trim(), '');
    for (const to of ['Orchard planner two', 'tile-worker', 'invented']) {
      assert.equal(w.send({ tool_input: { to, message: status } }).stdout.trim(), '', to);
    }
    assert.deepEqual(w.rows().map((x) => [x.target, x.decision]), [['name', 'deny'], ['name', 'deny'], ['name', 'deny'], ['name', 'allow']]);
    // a coordinator renamed in the app is followed: the title is read each time
    w.record(COORD, COORD_CLI, null, { title: 'Orchard release lead' });
    assert.equal(decisionOf(w.send({ tool_input: { to: 'Orchard release lead', message: status } }).json), 'deny');
    assert.equal(w.send({ tool_input: { to: 'Orchard planner', message: status } }).stdout.trim(), '');
  } finally { w.fx.cleanup(); }
});

test('tagOf: a very long run of leading spaces is read in linear time', () => {
  const t0 = Date.now();
  assert.equal(tagOf(`${' '.repeat(200000)}x`), null);
  assert.equal(tagOf(`${' '.repeat(200000)}DONE: ok`), 'DONE');
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`);
});

test('addresses: names, unknown pipes and other address forms do not resolve', () => {
  const w = world();
  try {
    assert.equal(resolveTargetSession('worker-one', w.transcript), null);
    assert.equal(resolveTargetSession('uds:\\\\.\\pipe\\LOCAL\\cc-msg-orchard-nobody', w.transcript), null);
    assert.equal(resolveTargetSession('bridge:abc', w.transcript), null);
    assert.equal(resolveTargetSession(PIPE, join(w.fx.dir, 'missing.jsonl')), null);
    assert.equal(resolveTargetSession(undefined, w.transcript), null);
  } finally { w.fx.cleanup(); }
});

// ---- what passes untouched ------------------------------------------------------------------------------

test('hook: sends that are not child-to-coordinator pass with no output and no telemetry', () => {
  const w = world();
  try {
    const status = 'still working, about half done';
    const cases = [
      ['to a peer child by id', { to: PEER, message: status }],
      ['to a peer child by reply address', { to: PEER_PIPE, message: status }],
      ['to an unknown pipe', { to: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-orchard-stranger', message: status }],
      ['to an unknown session id', { to: 'local_orchard-other-0004', message: status }],
      ['to one of its own subagents', { to: 'tile-worker', message: status }],
      ['a structured message', { to: COORD, message: { type: 'shutdown_response', approve: true } }],
    ];
    for (const [label, tool_input] of cases) {
      const r = w.send({ tool_input });
      assert.equal(r.status, 0, label);
      assert.equal(r.stdout.trim(), '', label);
    }
    // from a subagent of the child: out of scope
    const sub = w.send({ agent_id: 'agent-1', agent_type: 'general-purpose', tool_input: { to: COORD, message: status } });
    assert.equal(sub.stdout.trim(), '');
    assert.equal(w.rows().length, 0);
  } finally { w.fx.cleanup(); }
});

test('hook: a coordinator, and a session with no record, may send untagged messages to anyone', () => {
  const w = world();
  try {
    // the coordinator is top-level (no spawnedFrom): to its child, by id and by address
    const toChild = runHook(HOOK, { session_id: COORD_CLI, transcript_path: w.transcript, tool_name: 'SendMessage', tool_input: { to: CHILD, message: 'go ahead' } }, { env: w.env });
    assert.equal(toChild.stdout.trim(), '');
    const toPipe = runHook(HOOK, { session_id: COORD_CLI, transcript_path: w.transcript, tool_name: 'SendMessage', tool_input: { to: PIPE, message: 'go ahead' } }, { env: w.env });
    assert.equal(toPipe.stdout.trim(), '');
    // a session the app has no record of
    const none = runHook(HOOK, { session_id: 'cli-unknown', transcript_path: w.transcript, tool_name: 'SendMessage', tool_input: { to: COORD, message: 'hello' } }, { env: w.env });
    assert.equal(none.stdout.trim(), '');
    assert.equal(w.rows().length, 0);
  } finally { w.fx.cleanup(); }
});

// ---- fail open ------------------------------------------------------------------------------------------

test('fail open: garbage input, damaged records, a missing folder and an unreadable transcript all pass', () => {
  const w = world();
  try {
    const bad = runHook(HOOK, undefined, { env: w.env });
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout.trim(), '');
    for (const payload of [{}, { session_id: CHILD_CLI }, { session_id: CHILD_CLI, tool_name: 'SendMessage', tool_input: 'x' }, { session_id: 5, tool_input: { to: COORD, message: 'x' } }]) {
      const r = runHook(HOOK, payload, { env: w.env });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '');
    }
    // a transcript that cannot be read: the pipe cannot be resolved
    const noTranscript = w.send({ transcript_path: join(w.fx.dir, 'nope.jsonl'), tool_input: { to: PIPE, message: 'status' } });
    assert.equal(noTranscript.stdout.trim(), '');
    // the child's record is damaged JSON and the folder is full of junk: no parent known
    writeFileSync(join(w.sessions, `${CHILD}.json`), `{"cliSessionId":"${CHILD_CLI}", broken`);
    writeFileSync(join(w.sessions, 'local_junk.json'), '');
    rmCache(w);
    const damaged = w.send({ tool_input: { to: COORD, message: 'status' } });
    assert.equal(damaged.stdout.trim(), '');
    // the whole folder is gone
    const gone = w.send({ tool_input: { to: COORD, message: 'status' } }, { AGENT_COMPANION_CODE_SESSIONS_DIR: join(w.fx.dir, 'no-such-folder') });
    assert.equal(gone.stdout.trim(), '');
    assert.equal(w.rows().length, 0);
  } finally { w.fx.cleanup(); }
});

function rmCache(w) {
  const f = join(w.fx.stateDir, 'state', 'coordinator-parent.json');
  if (existsSync(f)) writeFileSync(f, '{}');
}

// ---- the option -----------------------------------------------------------------------------------------

test('option: warn sends the message and tells the model to tag; off gates nothing; off is the default; block refuses', () => {
  const w = world({}, { block: false });
  try {
    const msg = { to: COORD, message: 'ack, continuing with the atlas packer' };
    const warn = w.send({ tool_input: msg }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'warn' });
    assert.equal(decisionOf(warn.json), 'proceed');
    assert.match(warn.json.hookSpecificOutput.additionalContext, /QUESTION, BLOCKED, DONE, CHANGE, FINDING or ANSWER/);
    const warnTagged = w.send({ tool_input: { to: COORD, message: 'ANSWER: use the 2x atlas' } }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'warn' });
    assert.equal(warnTagged.stdout.trim(), '');
    const off = w.send({ tool_input: msg }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'off' });
    assert.equal(off.stdout.trim(), '');
    const junk = w.send({ tool_input: msg }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'sometimes' });
    assert.equal(decisionOf(junk.json), 'proceed', 'an unknown value reads as warn');
    const dflt = w.send({ tool_input: msg }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: '' });
    assert.equal(dflt.stdout.trim(), '', 'unset gates nothing');
    const blocked = w.send({ tool_input: msg }, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'block' });
    assert.equal(decisionOf(blocked.json), 'deny');
    assert.deepEqual(w.rows().map((x) => [x.mode, x.decision, x.tag]), [
      ['warn', 'warn', null], ['warn', 'allow', 'ANSWER'], ['warn', 'warn', null], ['block', 'deny', null],
    ]);
  } finally { w.fx.cleanup(); }
});

test('option: the settings home value is read like any other option', () => {
  const w = world();
  try {
    mkdirSync(join(w.fx.stateDir, 'config'), { recursive: true });
    writeFileSync(join(w.fx.stateDir, 'config', 'settings.json'), JSON.stringify({ coordinator_message_gate: 'warn' }));
    const r = w.send({ tool_input: { to: COORD, message: 'status' } });
    assert.equal(decisionOf(r.json), 'proceed');
    writeFileSync(join(w.fx.stateDir, 'config', 'settings.json'), JSON.stringify({ coordinator_message_gate: 'off' }));
    assert.equal(w.send({ tool_input: { to: COORD, message: 'status' } }).stdout.trim(), '');
  } finally { w.fx.cleanup(); }
});

// ---- the parent lookup ----------------------------------------------------------------------------------

test('lookup: the parent comes from spawnedFrom; prior and last-assistant CLI ids match; a top-level session has none', () => {
  const w = world();
  try {
    const root = join(w.fx.dir, 'code-sessions');
    assert.equal(sessionRecord(CHILD_CLI, root).parent, COORD);
    assert.equal(sessionRecord(COORD_CLI, root).parent, null);
    assert.equal(sessionRecord('cli-nobody', root), null);
    w.record(CHILD, 'cli-child-new', COORD, { priorCliSessionIds: [CHILD_CLI, 'cli-child-older'], lastAssistantCliSessionId: 'cli-child-last' });
    for (const id of [CHILD_CLI, 'cli-child-older', 'cli-child-new', 'cli-child-last']) assert.equal(sessionRecord(id, root).parent, COORD, id);
  } finally { w.fx.cleanup(); }
});

test('lookup: a found parent is cached; "no parent" is cached only briefly', () => {
  const w = world();
  try {
    const root = join(w.fx.dir, 'code-sessions');
    const prev = process.env.AGENT_COMPANION_CODE_SESSIONS_DIR;
    process.env.AGENT_COMPANION_CODE_SESSIONS_DIR = root;
    try {
      assert.equal(parentOf(CHILD_CLI, { now: 1000 }), COORD);
      writeFileSync(join(w.sessions, `${CHILD}.json`), '{}'); // record gone from the folder's view
      assert.equal(parentOf(CHILD_CLI, { now: 2000 }), COORD, 'served from the cache');
      assert.equal(parentOf(COORD_CLI, { now: 1000 }), null);
      w.record(COORD, COORD_CLI, PEER); // now it has a parent
      assert.equal(parentOf(COORD_CLI, { now: 1000 + 60_000 }), null, 'negative answer still cached');
      assert.equal(parentOf(COORD_CLI, { now: 1000 + 11 * 60_000 }), PEER, 'negative answer expired');
      // a session with no record at all: remembered for two minutes, then looked up again
      assert.equal(parentOf('cli-late', { now: 5000 }), null);
      w.record('local_orchard-late-0005', 'cli-late', COORD);
      assert.equal(parentOf('cli-late', { now: 5000 + 60_000 }), null, 'still remembered as unknown');
      assert.equal(parentOf('cli-late', { now: 5000 + 3 * 60_000 }), COORD, 'found once the record exists');
    } finally {
      if (prev === undefined) delete process.env.AGENT_COMPANION_CODE_SESSIONS_DIR; else process.env.AGENT_COMPANION_CODE_SESSIONS_DIR = prev;
    }
  } finally { w.fx.cleanup(); }
});

// ---- the session-start rule -----------------------------------------------------------------------------

test('rule: the standing rule appears in a child session only, and not with the option off', () => {
  const w = world();
  try {
    const start = (sid, e = {}, more = {}) => runHook('hooks/standing-rules.mjs', { session_id: sid, ...more }, { env: { ...w.env, ...e }, args: ['--event', 'session-start'] });
    const text = (r) => (r.json ? r.json.hookSpecificOutput.additionalContext : '');
    const child = text(start(CHILD_CLI));
    assert.ok(child.includes(STANDING_RULE_TEXT), 'child gets the rule');
    assert.match(child, /QUESTION: .*BLOCKED: .*DONE: .*CHANGE: .*FINDING: .*ANSWER: .*CLOUD-TEST: /s);
    assert.match(child, /task card or task list; never message the coordinator to report progress or acknowledge/);
    assert.ok(!text(start(COORD_CLI)).includes(STANDING_RULE_TEXT), 'a top-level session does not');
    assert.ok(!text(start('cli-unknown')).includes(STANDING_RULE_TEXT), 'an unknown session does not');
    assert.ok(!text(start(CHILD_CLI, {}, { agent_id: 'agent-1' })).includes(STANDING_RULE_TEXT), 'a subagent of a child does not');
    assert.ok(!text(start(CHILD_CLI, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'off' })).includes(STANDING_RULE_TEXT), 'off removes it');
    assert.ok(text(start(CHILD_CLI, { CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE: 'warn' })).includes(STANDING_RULE_TEXT), 'warn keeps it');
  } finally { w.fx.cleanup(); }
});

test('rule: it is two lines, short, and inside the standing-rules budget alongside every other session-start rule', async () => {
  assert.equal(STANDING_RULE_TEXT.split('\n').length, 2);
  assert.ok(STANDING_RULE_TEXT.length < 450, `${STANDING_RULE_TEXT.length} chars`);
  const { defaultRules, renderRules } = await import('../hooks/lib/rules.mjs');
  const all = defaultRules().filter((r) => r.scope === 'session-start' && r.enabled);
  assert.ok(all.some((r) => r.id === 'child-coordinator-messages'));
  const rendered = renderRules(all, { maxChars: 3000 });
  assert.ok(!/more rules? dropped/.test(rendered), 'nothing is dropped at the shipped budget');
  assert.match(defaultRules().find((r) => r.id === 'child-coordinator-messages').note, /^Origin: /);
});

// ---- the lookup budget ----------------------------------------------------------------------------------
// Time is never measured: the budgets are counted in files read, and the clock is a fake that only moves when a test says so.

const LONG_AGO = new Date('2026-01-01T00:00:00Z');
// `n` small records that name nobody we ask for, all older than anything the world() wrote.
function filler(w, n) {
  for (let i = 0; i < n; i++) {
    const p = join(w.sessions, `local_filler-${String(i).padStart(5, '0')}.json`);
    writeFileSync(p, JSON.stringify({ sessionId: `local_filler-${i}`, cliSessionId: `cli-filler-${i}` }));
    utimesSync(p, LONG_AGO, new Date(LONG_AGO.getTime() + i * 1000));
  }
}
const countingRead = () => { const f = (p, enc) => { f.n += 1; return readFileSync(p, enc); }; f.n = 0; return f; };
function withRoot(w, fn) {
  const prev = process.env.AGENT_COMPANION_CODE_SESSIONS_DIR;
  process.env.AGENT_COMPANION_CODE_SESSIONS_DIR = join(w.fx.dir, 'code-sessions');
  try { return fn(); } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_CODE_SESSIONS_DIR; else process.env.AGENT_COMPANION_CODE_SESSIONS_DIR = prev; }
}

test('budget: 2000 records and an unknown id: few files are read and the answer is unknown, cached for two minutes', () => {
  const w = world();
  try {
    filler(w, 2000);
    withRoot(w, () => {
      const read = countingRead();
      assert.equal(parentOf('cli-not-yet-written', { now: 1_000_000, budget: { read } }), null);
      assert.ok(read.n > 0 && read.n <= LOOKUP_BUDGET.maxFiles, `read ${read.n} files, at most ${LOOKUP_BUDGET.maxFiles}`);
      const cache = JSON.parse(readFileSync(stateFile('coordinator-parent.json'), 'utf8'));
      assert.equal(cache['cli-not-yet-written'].parent, null);
      const again = countingRead();
      assert.equal(parentOf('cli-not-yet-written', { now: 1_000_000 + 60_000, budget: { read: again } }), null);
      assert.equal(again.n, 0, 'remembered for a minute: nothing read');
      parentOf('cli-not-yet-written', { now: 1_000_000 + 3 * 60_000, budget: { read: again } });
      assert.ok(again.n > 0, 'looked up again after two minutes');
    });
  } finally { w.fx.cleanup(); }
});

test('budget: a known child among the newest records is found with its parent, in a folder bigger than the file budget', () => {
  const w = world();
  try {
    filler(w, 2000);
    withRoot(w, () => {
      const read = countingRead();
      assert.equal(parentOf(CHILD_CLI, { now: 1000, budget: { read } }), COORD);
      assert.ok(read.n <= 5, `found among the first few files (${read.n} read)`);
    });
  } finally { w.fx.cleanup(); }
});

test('budget: the newest record wins after sorting, not the first one the walk meets', () => {
  const w = world();
  try {
    const dup = (name, parent, when) => {
      const p = join(w.sessions, name);
      writeFileSync(p, JSON.stringify({ sessionId: name.slice(0, -5), cliSessionId: 'cli-twice', spawnedFrom: { sessionId: parent } }));
      utimesSync(p, when, when);
    };
    filler(w, 60);
    dup('local_a-old.json', 'local_old-parent', new Date(Date.now() + 3600_000)); // sorts first by name, older
    dup('local_z-new.json', 'local_new-parent', new Date(Date.now() + 7200_000));
    const root = join(w.fx.dir, 'code-sessions');
    assert.equal(lookupRecord('cli-twice', root, { maxFiles: 2 }).rec.parent, 'local_new-parent');
    assert.equal(recordFiles(root).indexOf(join(w.sessions, 'local_z-new.json')) < recordFiles(root).indexOf(join(w.sessions, 'local_a-old.json')), true, 'newer first in the list');
  } finally { w.fx.cleanup(); }
});

test('budget: the millisecond limit ends the search too (fake clock), and the file limit counts only files read', () => {
  const w = world();
  try {
    filler(w, 300);
    const root = join(w.fx.dir, 'code-sessions');
    let t = 0;
    const read = countingRead();
    const r = lookupRecord('cli-nobody', root, { maxMs: 1000, clock: () => (t += 1), read }); // 1 ms per look at the clock
    assert.equal(r.rec, null);
    assert.equal(r.spent, null, 'a short folder is searched to its end: that is "no record", not "unknown"');
    t = 0;
    const slow = lookupRecord('cli-nobody', root, { maxMs: 400, clock: () => (t += 1), read: countingRead() });
    assert.ok(slow.spent && slow.spent.files < 300, `cut short after ${slow.spent && slow.spent.files} files`);
    t = 0;
    const inWalk = lookupRecord('cli-nobody', root, { maxMs: 100, clock: () => (t += 1), read: countingRead() });
    assert.deepEqual(inWalk.spent && inWalk.spent.files, 0, 'out of time while listing: nothing read, answer unknown');
    const capped = lookupRecord('cli-nobody', root, { maxFiles: 7, read: countingRead() });
    assert.equal(capped.spent.files, 7);
  } finally { w.fx.cleanup(); }
});

// ---- the session-start matching ---------------------------------------------------------------------------

test('start: a gate that throws, or one that spends the shared budget, silences only the rules behind it', async () => {
  const w = world();
  const prior = process.env.CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE;
  process.env.CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE = 'warn';
  try {
    const { matchRules, gateSatisfied } = await import('../hooks/lib/rules.mjs');
    const ids = (extra = {}) => matchRules({ scope: 'session-start', sessionId: CHILD_CLI, assumeChild: true, ...extra }).map((r) => r.id);
    const base = ids();
    assert.ok(base.includes('child-coordinator-messages'), 'the child rule is in the plain list');
    const others = base.filter((id) => id !== 'child-coordinator-messages');
    assert.ok(others.length > 3, 'and so are other rules');

    const slow = [];
    const thrower = (g, ...rest) => { if (g === 'child_session') throw new Error('boom'); return gateSatisfied(g, ...rest); };
    assert.deepEqual(ids({ gate: thrower, slow }), others, 'every other rule, in the same order');
    assert.deepEqual(slow, [], 'a throw is not a budget row');

    // The child_session gate takes longer than the whole shared budget: the next slow gate is not asked at all.
    let now = 0;
    const asked = [];
    const hog = (g, ...rest) => { asked.push(g); if (g === 'child_session') now += 10_000; return gateSatisfied(g, ...rest); };
    const got = ids({ gate: hog, clock: () => now, slow });
    assert.ok(!asked.includes('cloud-test-runners'), 'out of budget: that gate never ran');
    assert.deepEqual(slow.map((s) => [s.gate, s.files]), [['cloud-test-runners', 0]]);
    assert.ok(slow[0].ms >= 10_000);
    assert.deepEqual(got, base.filter((id) => !id.startsWith('cloud-test')), 'only the rules behind the skipped gate are gone');
  } finally { if (prior === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE; else process.env.CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE = prior; w.fx.cleanup(); }
});

test('start: a records lookup cut short by its budget is reported once with its files, and its rule stays silent', async () => {
  const w = world();
  try {
    const { matchRules } = await import('../hooks/lib/rules.mjs');
    filler(w, 50);
    const slow = [];
    const gate = (g, sid, ...rest) => {
      const budget = rest[rest.length - 1]; // the shared { until, clock } object the matching hands every slow gate
      return g === 'child_session' && !!withRoot(w, () => parentOf('cli-not-written-yet', { now: 1, budget: Object.assign(budget, { maxFiles: 3 }) }));
    };
    const got = matchRules({ scope: 'session-start', sessionId: 'cli-not-written-yet', gate, slow }).map((r) => r.id);
    assert.ok(!got.includes('child-coordinator-messages'));
    assert.equal(slow.length, 1);
    assert.equal(slow[0].gate, 'child_session');
    assert.equal(slow[0].files, 3);
    assert.ok(Number.isInteger(slow[0].ms));
  } finally { w.fx.cleanup(); }
});

// ---- the send gate with many records ----------------------------------------------------------------------

test('send gate: an untagged message of a child whose record is among the newest is still blocked, with 500 older records', () => {
  const w = world();
  try {
    filler(w, 500);
    const r = w.send({ tool_input: { to: COORD, message: 'still working on it' } });
    assert.equal(decisionOf(r.json), 'deny');
    const ok = w.send({ tool_input: { to: COORD, message: 'DONE: finished' } });
    assert.equal(ok.stdout.trim(), '');
  } finally { w.fx.cleanup(); }
});

test('tagOf: a tag followed by a non-ASCII letter is not a tag', () => {
  assert.equal(tagOf('DONE' + String.fromCharCode(233) + ' all merged'), null);
  assert.equal(tagOf('DONE' + String.fromCharCode(233)), null);
  assert.equal(tagOf('DONE all merged'), 'DONE');
});
