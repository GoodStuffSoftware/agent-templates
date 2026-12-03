// MCP failure hint (hooks/mcp-failure.mjs): classifier, repeat control, wording, options.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import { classify, decide, serverOf, displayName } from '../hooks/lib/mcp-failure.mjs';

const HOOK = 'hooks/mcp-failure.mjs';
let n = 0;
const fail = (server, error, extra) => ({
  session_id: `mcpf-sess-${process.pid}`, hook_event_name: 'PostToolUseFailure',
  tool_name: `mcp__${server}__do_thing`, tool_input: {}, error, is_interrupt: false, ...extra,
});
const run = (fx, payload, env) => runHook(HOOK, { cwd: fx.dir, ...payload }, { env });
const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext ?? '';
const rows = (fx) => {
  const f = join(fx.stateDir, 'telemetry', 'mcp-failure.jsonl');
  return existsSync(f) ? readJsonl(f) : [];
};
const UUID = 'abcdef' + 'ab-1111-2222-3333-444455556666';
const E502 = 'Error POSTing to endpoint: Error 502: Bad gateway';

test('classifier table', () => {
  const c = (server, error, extra) => classify(fail(server, error, extra));
  assert.equal(c('plugin_acme_agent-bus', E502), 'connection');
  assert.equal(c('plugin_acme_bus', 'Streamable HTTP error: Error POSTing to endpoint (HTTP 502)'), 'connection');
  assert.equal(c(UUID, "The connector's server isn't responding. You can try again."), 'connection');
  assert.equal(c('acme-deploy', '[unreachable] Cannot reach the cockpit (fetch failed)'), 'other');
  assert.equal(c('connectors', 'Tool call failed: 404'), 'other');
  assert.equal(c('x', 'MCP error -32602: Invalid params'), 'other');
  assert.equal(c('x', 'rate_limited'), 'other');
  assert.equal(c('x', 'PreToolUse:mcp__x__y hook error: blocked'), 'silent-hook');
  assert.equal(c('x', 'Error POSTing to endpoint: HTTP 401 Unauthorized'), 'auth');
  assert.equal(c('x', E502, { is_interrupt: true }), 'silent-interrupt');
  assert.equal(c('ccd_turn', E502), 'silent-ignored');
  assert.equal(c('claude-in-chrome', 'Claude in Chrome is not connected'), 'silent-ignored');
});

test('classifier: status codes count only in an HTTP or transport context', () => {
  const c = (error) => classify(fail('srv', error));
  assert.equal(c('row 503 not found'), 'other');
  assert.equal(c('expected 504 items, got 3'), 'other');
  assert.equal(c('page 530 of 900 is empty'), 'other');
  assert.equal(c('HTTP 530'), 'connection');
  assert.equal(c('request failed with status 503'), 'connection');
  assert.equal(c('Error POSTing to endpoint: Error 1033: Cloudflare Tunnel error, status 530'), 'connection');
  assert.equal(c('Error POSTing to https://x.example/rpc: 530'), 'connection');
});

test('serverOf and displayName', () => {
  assert.equal(serverOf({ tool_name: 'mcp__plugin_acme_bus__send', mcp_server: { name: 'zed' } }), 'zed');
  assert.equal(serverOf({ tool_name: 'mcp__plugin_acme_bus__send' }), 'plugin_acme_bus');
  assert.match(displayName(UUID), /^connector abcdef/);
});

test('decide: cooldown and hour cap', () => {
  const o = { key: 'main|a', agentKey: 'main', cooldownMs: 1800000, hourCap: 3 };
  let r = decide({ ...o, state: {}, nowMs: 1000 });
  assert.equal(r.tell, true);
  assert.equal(decide({ ...o, state: r.state, nowMs: 2000 }).tell, false);
  assert.equal(decide({ ...o, state: r.state, nowMs: 1000 + 1800000 }).tell, true);
  let st = {};
  const told = ['a', 'b', 'c', 'd'].map((s, i) => { const d = decide({ ...o, key: `main|${s}`, state: st, nowMs: 1000 + i }); st = d.state; return d.tell; });
  assert.deepEqual(told, [true, true, true, false]);
});

test('connection error tells once, then stays silent within the cooldown', () => {
  const fx = makeFixture();
  try {
    const a = run(fx, fail('plugin_acme_agent-bus', E502));
    assert.equal(a.status, 0);
    assert.match(ctx(a), /^\[agent-companion\] MCP server `plugin_acme_agent-bus` looks down/);
    assert.equal(a.json.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
    assert.equal(ctx(run(fx, fail('plugin_acme_agent-bus', E502))), '');
    const r = rows(fx);
    assert.equal(r.length, 2);
    assert.deepEqual(r.map((x) => x.told), [true, false]);
    assert.ok(r.every((x) => x.class === 'connection' && !JSON.stringify(x).includes('Bad gateway')));
  } finally { fx.cleanup(); }
});

test('after the cooldown it tells again', () => {
  const fx = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_MCP_FAILURE_COOLDOWN_MIN: '0.0001' };
    assert.notEqual(ctx(run(fx, fail('srv-a', E502), env)), '');
    const t = Date.now(); while (Date.now() - t < 80) { /* wait past 6 ms */ }
    assert.notEqual(ctx(run(fx, fail('srv-a', E502), env)), '');
  } finally { fx.cleanup(); }
});

test('cooldown 0 means no cooldown (the hour cap still holds)', () => {
  const fx = makeFixture();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_MCP_FAILURE_COOLDOWN_MIN: '0' };
    assert.notEqual(ctx(run(fx, fail('srv-z', E502), env)), '');
    assert.notEqual(ctx(run(fx, fail('srv-z', E502), env)), '');
    assert.notEqual(ctx(run(fx, fail('srv-z', E502), env)), '');
    assert.equal(ctx(run(fx, fail('srv-z', E502), env)), '', 'the fourth in the hour is capped');
  } finally { fx.cleanup(); }
});

test('hour cap: three servers tell, the fourth is silent', () => {
  const fx = makeFixture();
  try {
    const got = ['s1', 's2', 's3', 's4'].map((s) => ctx(run(fx, fail(s, E502))) !== '');
    assert.deepEqual(got, [true, true, true, false]);
  } finally { fx.cleanup(); }
});

test('wording: main mentions the connector status tool, a subagent mentions its lead', () => {
  const fx = makeFixture();
  try {
    const m = ctx(run(fx, fail('srv-m', E502)));
    assert.match(m, /session_connectors_status/);
    const s = ctx(run(fx, fail('srv-m', E502, { agent_id: 'agent-1', agent_type: 'ac-sonnet-low' })));
    assert.match(s, /lead/);
    assert.doesNotMatch(s, /ccd_connectors/);
    assert.ok(m.length < 900 && s.length < 900);
    // deduped separately: main was told, the subagent was told too; a second subagent call is silent
    assert.equal(ctx(run(fx, fail('srv-m', E502, { agent_id: 'agent-1' }))), '');
  } finally { fx.cleanup(); }
});

test('silent cases: interrupt, ignored server, auth, option off, other', () => {
  const fx = makeFixture();
  try {
    assert.equal(ctx(run(fx, fail('srv-i', E502, { is_interrupt: true }))), '');
    assert.equal(ctx(run(fx, { ...fail('ccd_turn', E502), tool_name: 'mcp__ccd_turn__update_plan' })), '');
    assert.equal(ctx(run(fx, fail('srv-i', 'HTTP 401 Unauthorized'))), '');
    assert.equal(ctx(run(fx, fail('srv-i', 'Tool call failed: 404'))), '');
    assert.equal(ctx(run(fx, fail('srv-off', E502), { CLAUDE_PLUGIN_OPTION_MCP_FAILURE_HINT: 'false' })), '');
    assert.equal(ctx(run(fx, { ...fail('x', E502), tool_name: 'Bash' })), '');
  } finally { fx.cleanup(); }
});

