// The note for a session that keeps auto-compacting (scripts/lib/compact-loop.mjs, carried by hooks/checkpoint-trigger.mjs).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { noteText, recordCompaction, loopNote, loopStatePath, COMPACTIONS_LOG } from '../scripts/lib/compact-loop.mjs';

const HOOK = 'hooks/checkpoint-trigger.mjs';
const SID = '87654321-1111-4222-8333-444444444444';
const run = (event, payload, env = {}) => runHook(HOOK, payload, { args: ['--event', event], env });

// One compaction through the hook's two events; returns the note text the session start added, or ''.
function compact(sid = SID, trigger = 'auto', env = {}) {
  run('precompact', { session_id: sid, trigger }, env);
  const r = run('compact', { session_id: sid, source: 'compact' }, env);
  assert.equal(r.status, 0);
  return r.json?.hookSpecificOutput?.additionalContext || '';
}

test('two compactions give no note, three give one, the fourth is quiet, a new session starts at zero', () => {
  const { cleanup } = makeFixture();
  try {
    assert.equal(compact(), '');
    assert.equal(compact(), '');
    assert.match(compact(), /auto-compacted 3 times in the last hour/);
    assert.equal(compact(), '');
    assert.equal(compact('99999999-1111-4222-8333-444444444444'), '');
  } finally { cleanup(); }
});

test('manual compactions do not count; checkpoint off still notes; 0 hours turns the note off', () => {
  const { cleanup } = makeFixture();
  try {
    const off = { CLAUDE_PLUGIN_OPTION_CHECKPOINT: '0' };
    compact(SID, 'auto', off);
    compact(SID, 'auto', off);
    assert.equal(compact(SID, 'manual', off), '');
    assert.match(compact(SID, 'auto', off), /auto-compacted 3 times/);
    const none = { CLAUDE_PLUGIN_OPTION_COMPACT_LOOP_NOTE_HOURS: '0' };
    const other = '11111111-1111-4222-8333-444444444444';
    for (let i = 0; i < 3; i += 1) assert.equal(compact(other, 'auto', none), '');
  } finally { cleanup(); }
});

test('the window is one hour and the quiet time ends', () => {
  const { cleanup } = makeFixture();
  try {
    const t = Date.parse('2027-01-01T00:00:00Z');
    const min = 60000;
    for (const m of [0, 40, 70]) recordCompaction(SID, 'auto', t + m * min);
    assert.equal(loopNote(SID, t + 70 * min), null);
    recordCompaction(SID, 'auto', t + 80 * min);
    assert.ok(loopNote(SID, t + 80 * min));
    for (const m of [400, 410, 420]) recordCompaction(SID, 'auto', t + m * min);
    assert.ok(loopNote(SID, t + 420 * min));
  } finally { cleanup(); }
});

test('the note never suggests a new session or capping leads', () => {
  assert.doesNotMatch(noteText(3), /fresh|new session|new chat|restart|start over|\/clear|\bcap(s|ped|ping)?\b|fewer leads|limit the (number|leads)/i);
});

test('a compaction that never finished is not counted, and old state files are pruned', () => {
  const { cleanup } = makeFixture();
  try {
    run('precompact', { session_id: SID, trigger: 'auto' });
    assert.equal(existsSync(join(telemetryDir(), COMPACTIONS_LOG)), false);
    const old = loopStatePath('22222222-1111-4222-8333-444444444444');
    writeFileSync(old, '{}');
    const past = new Date(Date.now() - 15 * 86400000);
    utimesSync(old, past, past);
    run('compact', { session_id: SID, source: 'compact' });
    assert.equal(existsSync(join(telemetryDir(), COMPACTIONS_LOG)), true);
    assert.equal(existsSync(old), false);
  } finally { cleanup(); }
});
