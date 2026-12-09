// The generic scout signal list moved from the scout-surface hook into the catch-up note (0.36.1).
// A kind that repeats in the scout result is listed once; the scout-surface hook itself says nothing about it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import { stateFile } from '../hooks/lib/context.mjs';

test('repeated scout signal kinds are listed once in the catch-up note; the scout hook stays silent', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const kinds = ['spawn_activity', 'routing_trial_review_due', 'model_benchmark_suggested', 'routing_trial_review_due',
      'model_benchmark_suggested', 'routing_trial_review_due', 'session_outdated'];
    const f = stateFile('scout-latest.json');
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ checkedAt: new Date().toISOString(), signals: kinds.map((kind) => ({ kind, detail: 'd' })) }));
    const hook = runHook('hooks/scout-surface.mjs', { session_id: 's-dedupe', cwd: dir }, { cwd: dir });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout.trim(), '', 'no passive list at session start any more');
    const payload = { session_id: 's-dedupe', cwd: dir, prompt: 'next' };
    runHook('hooks/session-delta.mjs', { ...payload, source: 'startup' }, { cwd: dir, args: ['--event', 'snapshot'] });
    const res = runHook('hooks/session-delta.mjs', payload, { cwd: dir, args: ['--event', 'diff'] });
    assert.equal(res.status, 0, res.stderr);
    const ctx = res.json?.hookSpecificOutput?.additionalContext || '';
    assert.match(ctx, /New flags: /);
    for (const k of ['routing_trial_review_due', 'model_benchmark_suggested', 'spawn_activity', 'session_outdated']) {
      assert.equal(ctx.split(k).length - 1, 1, `${k} appears once`);
    }
  } finally { cleanup(); }
});
