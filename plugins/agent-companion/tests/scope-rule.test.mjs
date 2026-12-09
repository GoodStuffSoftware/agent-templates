// Token bleed guard, phase 1: the scope clause the spawn guard appends to a
// brief, the self-review step, and (since 0.31.46) no hard maxTurns on any shipped
// agent definition: long runs get the soft note in long-run.test.mjs instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture, runHook } from './helpers.mjs';
import {
  SCOPE_MARKER, scopeKind,
} from '../hooks/lib/scope-rule.mjs';
import { selfReviewBlock } from '../hooks/lib/self-review.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STEP = 'Remove or flag to the lead anything you built that the brief did not ask for.';

test('selection by TYPE', () => {
  for (const t of ['bounded-feature', 'integration', 'debug-root-cause', 'large-refactor', 'novel-design', 'critical-change', 'mechanical-edit']) {
    assert.equal(scopeKind(t, null), 'writer', t);
  }
  for (const t of ['lookup', 'research', 'explore', 'survey', 'verify']) assert.equal(scopeKind(t, null), 'lookup', t);
  for (const t of ['code-review', 'operate', 'made-up-type']) assert.equal(scopeKind(t, 'writer'), null, t);
});

test('selection by ROLE when there is no TYPE', () => {
  assert.equal(scopeKind(null, 'writer'), 'writer');
  assert.equal(scopeKind(null, 'fixer'), 'writer');
  assert.equal(scopeKind(null, 'lookup'), 'lookup');
  assert.equal(scopeKind(null, 'reviewer'), null);
  assert.equal(scopeKind(null, null), null);
});

function spawnGuard(dir, prompt) {
  return runHook('hooks/spawn-guard.mjs', {
    session_id: 'sess-scope-1', agent_type: 'main', cwd: dir,
    tool_input: { subagent_type: 'agent-companion:ac-sonnet-low', model: 'sonnet', description: 'x', prompt },
  });
}

test('spawn guard no longer appends a scope clause (cut in 0.36.1)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const briefs = ['TYPE: bounded-feature', 'ROLE: writer', 'add the flag'].join('\n');
    const lookups = ['TYPE: lookup', 'ROLE: lookup', 'find the flag'].join('\n');
    for (const prompt of [briefs, lookups]) {
      const r = spawnGuard(dir, prompt);
      assert.equal(r.status, 0, r.stderr);
      const p = String(r.json?.hookSpecificOutput?.updatedInput?.prompt || '');
      assert.ok(!p.includes(SCOPE_MARKER), p);
    }
  } finally {
    cleanup();
  }
});

test('the self-review step is in the generated block and in every rung that carries the block', () => {
  const rung = { agent: 'ac-sonnet-high', model: 'sonnet', effort: 'high' };
  assert.ok(selfReviewBlock(rung).includes(STEP));
  let carried = 0;
  for (const f of readdirSync(join(ROOT, 'agents'))) {
    const t = readFileSync(join(ROOT, 'agents', f), 'utf8');
    if (t.includes('self-review protocol BEGIN')) { carried += 1; assert.ok(t.includes(STEP), f); }
  }
  assert.ok(carried >= 1);
});

test('no shipped agent definition carries a hard maxTurns in its frontmatter (soft long-run note instead)', () => {
  const files = readdirSync(join(ROOT, 'agents')).filter((f) => f.endsWith('.md'));
  assert.ok(files.some((f) => f.startsWith('ac-browser')) && files.some((f) => f.startsWith('ac-sonnet')));
  for (const f of files) {
    const t = readFileSync(join(ROOT, 'agents', f), 'utf8').replace(/\r\n/g, '\n');
    const fm = t.split('\n---\n')[0];
    assert.doesNotMatch(fm, /^maxTurns:/m, f);
  }
});
