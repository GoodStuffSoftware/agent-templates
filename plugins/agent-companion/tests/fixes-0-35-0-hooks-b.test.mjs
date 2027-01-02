// 0.35.0 fix round (leg F2b): plan-allowance sampling and final row, self-update lookback and hashed project,
// read-cap without the read-dedupe import, no checkpoint restore rows.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { pathKey } from '../hooks/lib/context.mjs';
import { pathHash, pathKeyOf } from '../hooks/lib/read-dedupe.mjs';
import { writeMarkerAtomic, buildMarker } from '../scripts/lib/checkpoint.mjs';

// These cases are written against a 300 line cap; the shipped default is covered in shipped-defaults.test.mjs.
process.env.CLAUDE_PLUGIN_OPTION_READ_CAP_LINES = '300';

const tel = (fx, name) => {
  const f = join(fx.stateDir, 'telemetry', name);
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

// --- plan-allowance ------------------------------------------------------------------------------------------------

const SID = 'sess-allow-b';
const OFF_CTX = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '0', CLAUDE_PLUGIN_OPTION_SUBAGENT_CEILING_TOKENS: '0' };
const user = (t) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: t } })}\n`;
const BIG = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 10_000_000, cache_creation_input_tokens: 0 }; // 2 units a request; 1% = 28.6 units
const turn = (id) => `${JSON.stringify({ type: 'assistant', requestId: id, message: { id: `m_${id}`, model: 'claude-sonnet-5-5', usage: BIG } })}\n`;
const turns = (prefix, n) => Array.from({ length: n }, (_, i) => turn(`${prefix}${i}`)).join('');

function layout(fx, id, budgetPct = 1) {
  const sub = join(fx.dir, '.claude', 'projects', 'proj-allow-b', SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  const lead = join(fx.dir, '.claude', 'projects', 'proj-allow-b', `${SID}.jsonl`);
  writeFileSync(lead, '');
  const file = join(sub, `agent-${id}.jsonl`);
  writeFileSync(file, user(`TYPE: integration\nBUDGET: ${budgetPct}%\nbuild it`) + turn('first'));
  writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'x', spawnDepth: 1 }));
  return { lead, file, add: (prefix, n) => appendFileSync(file, turns(prefix, n)) };
}
const pre = (lead, id) => ({
  hook_event_name: 'PreToolUse', session_id: SID, transcript_path: lead, cwd: 'x', permission_mode: 'default',
  agent_id: id, agent_type: 'agent-companion:ac-sonnet-high', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1',
});
const go = (lead, id, env = {}) => runHook('hooks/subagent-context.mjs', pre(lead, id), { env: { ...OFF_CTX, ...env } });
const stop = (lead, id, file, env = {}) => runHook('hooks/runaway-check.mjs', {
  hook_event_name: 'SubagentStop', session_id: SID, transcript_path: lead, agent_transcript_path: file, agent_id: id,
  agent_type: 'agent-companion:ac-sonnet-high', last_assistant_message: 'STATUS: done', cwd: 'x',
}, { env: { ...OFF_CTX, ...env } });
// Make the throttle window pass without sleeping: the meter file keeps the time of the last read.
function ageMeter(fx, id) {
  const f = join(fx.stateDir, 'state', 'allowance', `${id}.meter.json`);
  const st = JSON.parse(readFileSync(f, 'utf8'));
  st.at = 0;
  writeFileSync(f, JSON.stringify(st));
}

test('allowance: after both notices the reading is still recorded, throttled, every 10 points; the stop writes the last reading', () => {
  const fx = makeFixture();
  try {
    const { lead, file, add } = layout(fx, 'b-1');
    go(lead, 'b-1');
    add('a', 11); // 83.9%: the 80 notice
    go(lead, 'b-1');
    add('b', 3); // 104.9%: the 100 notice
    go(lead, 'b-1');
    let rows = tel(fx, 'allowance.jsonl');
    const last = () => rows[rows.length - 1];
    assert.equal(last().notice_100, true);
    assert.ok(last().final_pct > 100 && last().final_pct < 110, String(last().final_pct));
    const n = rows.length;
    // both marks fired: a call inside the throttle window reads nothing and writes nothing
    add('c', 5);
    go(lead, 'b-1');
    assert.equal(tel(fx, 'allowance.jsonl').length, n, 'throttled');
    // outside the window the meter reads again: the reading moved past another 10-point step, so a sample row
    ageMeter(fx, 'b-1');
    go(lead, 'b-1');
    rows = tel(fx, 'allowance.jsonl');
    assert.equal(rows.length, n + 1);
    assert.ok(last().final_pct > 120, `${last().final_pct}`);
    // a call that reads again but stays inside the same step writes no row
    ageMeter(fx, 'b-1');
    go(lead, 'b-1');
    assert.equal(tel(fx, 'allowance.jsonl').length, n + 1, 'not a new 10-point step');
    // the worker's last turn comes after its last tool call: the stop meters it and writes the final row
    add('e', 10);
    const s = stop(lead, 'b-1', file);
    assert.equal(s.status, 0);
    rows = tel(fx, 'allowance.jsonl');
    assert.equal(rows.length, n + 2);
    assert.ok(last().final_pct > 150, `${last().final_pct}`);
    assert.equal(last().notice_100, true);
    assert.equal(last().agent_id, 'b-1');
  } finally { fx.cleanup(); }
});

test('allowance: a worker that crosses 100 only in its last turn is counted (the stop sends no notice)', () => {
  const fx = makeFixture();
  try {
    const { lead, file, add } = layout(fx, 'b-2');
    go(lead, 'b-2');
    add('a', 3);
    go(lead, 'b-2');
    add('b', 15);
    const s = stop(lead, 'b-2', file);
    assert.equal(s.stdout.trim(), '', 'nothing printed at the stop');
    const rows = tel(fx, 'allowance.jsonl');
    const last = rows[rows.length - 1];
    assert.ok(last.final_pct > 100, String(last.final_pct));
    assert.equal(last.notice_100, false, 'no notice was sent, so none is claimed');
    // the stop did not use up the 100 notice
    const again = go(lead, 'b-2');
    assert.match(again.json?.hookSpecificOutput?.additionalContext || '', /whole 1% allowance/);
  } finally { fx.cleanup(); }
});

test('allowance: notice_80 is null (not applicable) when allowance_notice_pct is 100', () => {
  const fx = makeFixture();
  try {
    const { lead, file, add } = layout(fx, 'b-3');
    const env = { CLAUDE_PLUGIN_OPTION_ALLOWANCE_NOTICE_PCT: '100' };
    go(lead, 'b-3', env);
    add('a', 15);
    go(lead, 'b-3', env);
    stop(lead, 'b-3', file, env);
    const rows = tel(fx, 'allowance.jsonl');
    assert.ok(rows.length >= 1);
    for (const r of rows) assert.equal(r.notice_80, null);
    assert.equal(rows[rows.length - 1].notice_100, true);
  } finally { fx.cleanup(); }
});

test('allowance: rows are not written on every tool call', () => {
  const fx = makeFixture();
  try {
    const { lead, add } = layout(fx, 'b-4', 3); // 3% = 85.8 units: 2 units a request
    go(lead, 'b-4');
    for (let i = 0; i < 4; i++) { add(`p${i}`, 1); go(lead, 'b-4'); } // 5 requests: about 11.6%: one 10-point step
    assert.ok(tel(fx, 'allowance.jsonl').length <= 1, `${tel(fx, 'allowance.jsonl').length} rows`);
  } finally { fx.cleanup(); }
});

// --- self-update ---------------------------------------------------------------------------------------------------

const RUNNING = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
function writeInstalled(dir, version) {
  mkdirSync(join(dir, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'agent-companion@agent-templates': [{ scope: 'user', version, installPath: join(dir, 'x'), lastUpdated: new Date(Date.now() - 60_000).toISOString() }] },
  }));
}
const startSession = (fx, sid, source = 'startup') =>
  runHook('hooks/self-update.mjs', { hook_event_name: 'SessionStart', session_id: sid, cwd: fx.dir, source }, { env: { CLAUDE_PID: `p-${sid}` } });
function seedRows(fx, rows) {
  mkdirSync(join(fx.stateDir, 'telemetry'), { recursive: true });
  appendFileSync(join(fx.stateDir, 'telemetry', 'self-update.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}
const stale = (fx, shown) => ({ at: '2026-12-01T10:00:00Z', session_id: 'old', project: pathKey(fx.dir), running: '0.0.1', installed: '0.0.2', shown, recovered: false });

test('self-update: the project is a path hash, never the folder', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, RUNNING);
    startSession(fx, 'sa');
    const rows = tel(fx, 'self-update.jsonl');
    assert.equal(rows.length, 1);
    assert.match(rows[0].project, /^path:[0-9a-f]{12}$/);
    assert.equal(rows[0].project, pathKey(fx.dir));
    assert.ok(!JSON.stringify(rows[0]).includes(fx.dir.replace(/\\/g, '/')), 'no raw path in the row');
  } finally { fx.cleanup(); }
});

test('self-update: recovered looks back past a resume row that showed no notice', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, RUNNING);
    seedRows(fx, [stale(fx, true), stale(fx, false)]); // session A saw the notice; A was resumed (still stale, no notice)
    startSession(fx, 'sb');
    const rows = tel(fx, 'self-update.jsonl');
    assert.equal(rows[rows.length - 1].recovered, true);
  } finally { fx.cleanup(); }
});

test('self-update: the lookback stops at the last row that ran the installed version; other projects do not count', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, RUNNING);
    const same = { ...stale(fx, false), running: RUNNING, installed: RUNNING };
    seedRows(fx, [stale(fx, true), same]); // recovered already counted by the row between
    startSession(fx, 'sb');
    assert.equal(tel(fx, 'self-update.jsonl').pop().recovered, false);
    const fx2 = makeFixture();
    try {
      writeInstalled(fx2.dir, RUNNING);
      seedRows(fx2, [{ ...stale(fx2, true), project: 'path:000000000000' }]);
      startSession(fx2, 'sc');
      assert.equal(tel(fx2, 'self-update.jsonl').pop().recovered, false);
    } finally { fx2.cleanup(); }
  } finally { fx.cleanup(); }
});

test('self-update: each notice shown writes one row naming the copy and both versions', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, '99.0.0');
    startSession(fx, 'sn');
    const notices = () => tel(fx, 'self-update.jsonl').filter((r) => r.kind === 'notice');
    assert.equal(tel(fx, 'self-update.jsonl').length, 2, 'the session-load row and the notice row');
    assert.equal(notices().length, 1);
    const [n] = notices();
    assert.equal(n.session_id, 'sn');
    assert.equal(n.project, pathKey(fx.dir));
    assert.equal(n.copy, 'plugin');
    assert.equal(n.running, RUNNING);
    assert.equal(n.installed, '99.0.0');
    assert.equal(n.self, true);
    assert.deepEqual(n.notified, [{ plugin: 'agent-companion', installed: '99.0.0' }]);
    assert.equal(n.shown, true);
    runHook('hooks/self-update.mjs', { hook_event_name: 'UserPromptSubmit', session_id: 'sn', cwd: fx.dir }, { env: { CLAUDE_PID: 'p-sn' } });
    assert.equal(notices().length, 1, 'no second notice, no second row');
  } finally { fx.cleanup(); }
});

test('self-update: a notice about another plugin does not end the recovered lookback', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, RUNNING);
    const other = { ...stale(fx, true), kind: 'notice', self: false, running: RUNNING, installed: RUNNING };
    seedRows(fx, [stale(fx, true), other]);
    startSession(fx, 'sb');
    assert.equal(tel(fx, 'self-update.jsonl').pop().recovered, true);
  } finally { fx.cleanup(); }
});

// --- read-cap ------------------------------------------------------------------------------------------------------

test('read-cap: the hook does not import read-dedupe, and its path_hash still equals read-dedupe\'s', () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'read-cap.mjs'), 'utf8');
  assert.ok(!/^\s*import[^\n]*read-dedupe/m.test(src), 'no static import of read-dedupe');
  const fx = makeFixture();
  try {
    writeFileSync(join(fx.dir, 'big.txt'), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    const r = runHook('hooks/read-cap.mjs', {
      session_id: 'sess-cap', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'big.txt' },
      agent_id: 'agent-cap-1', agent_type: 'general-purpose',
    });
    assert.equal(r.json.hookSpecificOutput.updatedInput.limit, 300);
    const rows = tel(fx, 'read-cap.jsonl');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].path_hash, pathHash(pathKeyOf('big.txt', fx.dir)));
  } finally { fx.cleanup(); }
});

// --- checkpoint restore rows ---------------------------------------------------------------------------------------

test('checkpoint: the restore path writes no checkpoint.jsonl row and no marker path', () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'checkpoint-trigger.mjs'), 'utf8');
  assert.ok(!src.includes('checkpoint.jsonl'));
  const fx = makeFixture();
  try {
    const sid = '12345678-1111-4222-8333-444444444444';
    const stateFile = join(fx.dir, 'SESSION-STATE.md');
    writeFileSync(stateFile, 'state line\n');
    writeMarkerAtomic(sid, buildMarker({ reason: 'account-switch', files: [stateFile], summaryChars: 11, now: new Date(Date.now() - 60000) }));
    const r = runHook('hooks/checkpoint-trigger.mjs', { session_id: sid, source: 'compact' }, { args: ['--event', 'compact'] });
    assert.match(r.json?.hookSpecificOutput?.additionalContext || '', /Durable state was offloaded/);
    assert.deepEqual(tel(fx, 'checkpoint.jsonl'), []);
  } finally { fx.cleanup(); }
});
