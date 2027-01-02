// hooks/self-update.mjs telemetry (0.35.0): telemetry/self-update.jsonl {at, session_id, project, running, installed,
// shown, recovered}, one row per real session load (startup, fresh resume). Output is unchanged by the row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';

const RUNNING = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;

function writeInstalled(dir, version) {
  mkdirSync(join(dir, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'agent-companion@agent-templates': [{ scope: 'user', version, installPath: join(dir, 'x'), lastUpdated: new Date(Date.now() - 60_000).toISOString() }] },
  }));
}
const start = (dir, sid, source, cwd = dir, env = {}, extra = {}) =>
  runHook('hooks/self-update.mjs', { hook_event_name: 'SessionStart', session_id: sid, cwd, source, ...extra }, { env: { CLAUDE_PID: `p-${sid}`, ...env } });
// Session-load rows only. A notice shown also writes its own row (kind: 'notice'), read by noticesOf.
const rowsOf = (fx) => allRows(fx).filter((r) => r.kind !== 'notice');
const noticesOf = (fx) => allRows(fx).filter((r) => r.kind === 'notice');
const allRows = (fx) => {
  const f = join(fx.stateDir, 'telemetry', 'self-update.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('self-update telemetry: a stale start writes shown:true; the next start on the installed version writes recovered:true once', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, '99.0.0');
    const a = start(fx.dir, 'sa', 'startup');
    assert.match(a.json?.systemMessage || '', /was updated after this session loaded/, 'notice output unchanged');
    let rows = rowsOf(fx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session_id, 'sa');
    assert.equal(rows[0].running, RUNNING);
    assert.equal(rows[0].installed, '99.0.0');
    assert.equal(rows[0].shown, true);
    assert.equal(rows[0].recovered, false);
    assert.ok(rows[0].at && rows[0].project);
    assert.equal(noticesOf(fx).length, 1, 'one notice row beside the load row');

    writeInstalled(fx.dir, RUNNING);
    const b = start(fx.dir, 'sb', 'startup');
    assert.equal(b.stdout.trim(), '', 'no notice, output unchanged');
    rows = rowsOf(fx);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[1].running, rows[1].installed, rows[1].shown, rows[1].recovered], [RUNNING, RUNNING, false, true]);

    start(fx.dir, 'sc', 'startup');
    rows = rowsOf(fx);
    assert.equal(rows.length, 3);
    assert.equal(rows[2].recovered, false, 'the previous row no longer shows a stale session');
    assert.equal(noticesOf(fx).length, 1, 'current starts write no notice row');
  } finally { fx.cleanup(); }
});

test('self-update telemetry: recovery is per project; other projects stay recovered:false', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, '99.0.0');
    start(fx.dir, 'sa', 'startup');
    writeInstalled(fx.dir, RUNNING);
    const other = join(fx.dir, 'other-project');
    mkdirSync(other, { recursive: true });
    start(fx.dir, 'sb', 'startup', other);
    const rows = rowsOf(fx);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].recovered, false);
    assert.deepEqual(noticesOf(fx).map((r) => r.session_id), ['sa']);
  } finally { fx.cleanup(); }
});

test('self-update telemetry: no row for compact, clear, a subagent, or the option off', () => {
  const fx = makeFixture();
  try {
    writeInstalled(fx.dir, '99.0.0');
    start(fx.dir, 'sa', 'compact');
    start(fx.dir, 'sb', 'clear');
    start(fx.dir, 'sc', 'startup', fx.dir, {}, { agent_id: 'worker-1' });
    start(fx.dir, 'sd', 'startup', fx.dir, { CLAUDE_PLUGIN_OPTION_VERSION_NOTICE: '0' });
    assert.deepEqual(rowsOf(fx), []);
  } finally { fx.cleanup(); }
});

test('self-update telemetry: no installed entry still writes a row, installed null', () => {
  const fx = makeFixture();
  try {
    start(fx.dir, 'se', 'startup');
    const rows = rowsOf(fx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].running, RUNNING);
    assert.equal(rows[0].installed, null);
  } finally { fx.cleanup(); }
});

function writeSettings(dir, { pluginEnabled }) {
  const hook = join(dir, '.claude', 'hooks', 'agent-companion-staleness.mjs');
  const g = { hooks: [{ type: 'command', command: 'node', args: [hook] }] };
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [g], UserPromptSubmit: [g] },
    enabledPlugins: pluginEnabled ? { 'agent-companion@agent-templates': true } : {},
  }));
}
const GLOBAL = { AGENT_COMPANION_GLOBAL_HOOK: '1' };

test('self-update telemetry: global mode with the plugin copy present gives one row, running non-null (either order, no double row)', () => {
  for (const order of ['plugin-first', 'global-first']) {
    const fx = makeFixture();
    try {
      mkdirSync(join(fx.dir, '.claude'), { recursive: true });
      writeInstalled(fx.dir, RUNNING);
      writeSettings(fx.dir, { pluginEnabled: true });
      const runPlugin = () => start(fx.dir, 'sg', 'startup');
      const runGlobal = () => start(fx.dir, 'sg', 'startup', fx.dir, GLOBAL);
      if (order === 'plugin-first') { runPlugin(); runGlobal(); } else { runGlobal(); runPlugin(); }
      const rows = rowsOf(fx);
      assert.equal(rows.length, 1, order);
      assert.equal(rows[0].running, RUNNING, order);
      assert.equal(rows[0].installed, RUNNING, order);
      assert.equal(rows[0].shown, false);
    } finally { fx.cleanup(); }
  }
});

test('self-update telemetry: global mode with no plugin copy gives one row with running null', () => {
  const fx = makeFixture();
  try {
    mkdirSync(join(fx.dir, '.claude'), { recursive: true });
    writeInstalled(fx.dir, RUNNING);
    writeSettings(fx.dir, { pluginEnabled: false });
    const a = start(fx.dir, 'sg', 'startup', fx.dir, GLOBAL);
    assert.equal(a.stdout.trim(), '', 'no notice, output unchanged');
    const rows = rowsOf(fx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].running, null);
    assert.equal(rows[0].installed, RUNNING);
  } finally { fx.cleanup(); }
});

test('self-update telemetry: global mode with a stale plugin copy marks the row shown, and the next current start recovers', () => {
  const fx = makeFixture();
  try {
    mkdirSync(join(fx.dir, '.claude'), { recursive: true });
    writeSettings(fx.dir, { pluginEnabled: true });
    writeInstalled(fx.dir, '99.0.0');
    start(fx.dir, 'sa', 'startup');
    start(fx.dir, 'sa', 'startup', fx.dir, GLOBAL);
    writeInstalled(fx.dir, RUNNING);
    start(fx.dir, 'sb', 'startup');
    start(fx.dir, 'sb', 'startup', fx.dir, GLOBAL);
    const rows = rowsOf(fx);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].running, rows[0].installed, rows[0].shown], [RUNNING, '99.0.0', true]);
    assert.deepEqual([rows[1].running, rows[1].shown, rows[1].recovered], [RUNNING, false, true]);
    assert.deepEqual(noticesOf(fx).map((r) => [r.session_id, r.copy]), [['sa', 'global']]);
  } finally { fx.cleanup(); }
});

import { rmSync } from 'node:fs';
function rmFile(f) { rmSync(f, { force: true }); }
