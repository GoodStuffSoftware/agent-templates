// Interrupt hook (Claude Code 2.1.335+): hooks/interrupt-event.mjs records the event; hooks/runaway-notice.mjs then scans for
// interrupted background workers only on the prompt after one (lib/interrupted-workers.mjs interruptScanPlan), and on every prompt
// of an older or unknown build.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { interruptEventsFile } from '../hooks/lib/interrupted-workers.mjs';

const AT = new Date(Date.now() - 3600e3).toISOString();

function session(fx, { sid, version }) {
  const proj = join(fx.dir, 'proj');
  const subs = join(proj, sid, 'subagents');
  mkdirSync(subs, { recursive: true });
  const lead = join(proj, `${sid}.jsonl`);
  writeFileSync(lead, JSON.stringify(version ? { type: 'user', version } : { type: 'user' }) + '\n');
  const worker = (id, name) => {
    const rec = { type: 'user', timestamp: AT, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
    writeFileSync(join(subs, `agent-${id}.jsonl`), JSON.stringify(rec) + '\n');
    writeFileSync(join(subs, `agent-${id}.meta.json`), JSON.stringify({ description: `job ${name}`, name, requestShape: 'background' }));
  };
  const prompt = (env = {}) => runHook('hooks/runaway-notice.mjs', { hook_event_name: 'UserPromptSubmit', session_id: sid, transcript_path: lead, prompt: 'go on' }, { env, args: ['--no-watch'] });
  const interrupt = (extra = {}) => runHook('hooks/interrupt-event.mjs', { hook_event_name: 'Interrupt', session_id: sid, source: 'user', reason: 'stop', via: 'terminal', ...extra });
  const text = (r) => (r.json ? r.json.hookSpecificOutput.additionalContext : '');
  return { worker, prompt, interrupt, text };
}

test('hook-delivered interrupt: on a 2.1.335+ build the scan runs after the hook event, not on a quiet prompt', () => {
  const fx = makeFixture();
  try {
    const t = session(fx, { sid: 'ih-1', version: '2.1.336' });
    assert.equal(t.prompt().stdout.trim(), '', 'first prompt: nothing interrupted');
    t.worker('w1', 'alpha');
    assert.equal(t.prompt().stdout.trim(), '', 'no hook event and the safety scan not due: the transcripts are not read');
    const r = t.interrupt();
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '');
    const rows = readFileSync(interruptEventsFile('ih-1'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].source, rows[0].reason, rows[0].via], ['user', 'stop', 'terminal']);
    assert.match(t.text(t.prompt()), /background worker interrupted: alpha "job alpha" \(w1\)/);
    assert.equal(t.prompt().stdout.trim(), '', 'event consumed: next prompt does not scan or report again');
  } finally { fx.cleanup(); }
});

test('older-host fallback: a build below 2.1.335, or one with no recorded version, scans on every prompt', () => {
  const fx = makeFixture();
  try {
    for (const [sid, version] of [['ih-old', '2.1.334'], ['ih-none', null]]) {
      const t = session(fx, { sid, version });
      assert.equal(t.prompt().stdout.trim(), '');
      t.worker('w1', 'beta');
      assert.match(t.text(t.prompt()), /beta "job beta"/, `${sid}: found without any hook event`);
      assert.equal(existsSync(interruptEventsFile(sid)), false);
    }
  } finally { fx.cleanup(); }
});

test('safety scan: a gated session still finds a worker no hook event announced, once the safety interval has passed', () => {
  const fx = makeFixture();
  try {
    const t = session(fx, { sid: 'ih-safe', version: '2.1.336' });
    t.prompt();
    t.worker('w1', 'gamma');
    assert.equal(t.prompt().stdout.trim(), '');
    assert.match(t.text(t.prompt({ AC_INTERRUPT_SAFETY_SCAN_MS: '0' })), /gamma "job gamma"/);
  } finally { fx.cleanup(); }
});

test('dedupe: the hook-triggered scan and the safety scan report a worker once', () => {
  const fx = makeFixture();
  try {
    const t = session(fx, { sid: 'ih-dup', version: '2.1.336' });
    t.prompt();
    t.worker('w1', 'delta');
    t.interrupt();
    t.interrupt(); // two events for one interrupt burst
    const first = t.text(t.prompt({ AC_INTERRUPT_SAFETY_SCAN_MS: '0' }));
    assert.equal(first.split('\n').length, 1);
    assert.match(first, /delta/);
    assert.equal(t.prompt({ AC_INTERRUPT_SAFETY_SCAN_MS: '0' }).stdout.trim(), '', 'a safety scan right after sees the same worker and stays silent');
    t.interrupt();
    assert.equal(t.prompt().stdout.trim(), '', 'a later event rescans, but the claimed worker is not told again');
  } finally { fx.cleanup(); }
});

test('unknown-event safety: other events, garbage input and subagent payloads write nothing and print nothing; hooks.json registers Interrupt', () => {
  const fx = makeFixture();
  try {
    const t = session(fx, { sid: 'ih-safe2', version: '2.1.336' });
    for (const payload of [{ hook_event_name: 'Stop', session_id: 'ih-safe2' }, { hook_event_name: 'Interrupt' }, { hook_event_name: 'Interrupt', session_id: 'ih-safe2', agent_id: 'w9' }]) {
      const r = runHook('hooks/interrupt-event.mjs', payload);
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '');
    }
    const garbled = runHook('hooks/interrupt-event.mjs', undefined);
    assert.equal(garbled.status, 0);
    assert.equal(garbled.stderr.trim(), '');
    assert.equal(existsSync(interruptEventsFile('ih-safe2')), false);
    assert.equal(t.prompt().stdout.trim(), '');
    const hooks = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
    assert.ok(hooks.Interrupt && hooks.Interrupt[0].hooks[0].args[0].endsWith('/hooks/interrupt-event.mjs'));
  } finally { fx.cleanup(); }
});
