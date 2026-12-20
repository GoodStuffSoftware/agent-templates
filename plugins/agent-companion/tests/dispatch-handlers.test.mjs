// hooks/handlers.json is the dispatcher's registry: one row per handler that
// the 0.36.2 hooks.json registered, field for field, in that file's order.
// hooks.json itself now lists dispatcher entries only, so the comparison runs
// against the frozen copy in fixtures/hooks-0.36.2.json (dispatch-registration.test.mjs covers hooks.json).

import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const PREFIX = '${CLAUDE_PLUGIN_ROOT}/hooks/';
const GROUPS = ['rules', 'start'];
const OWNERS = { 'spawn-guard.mjs': '^Agent$', 'bash-tail.mjs': '^(Bash|PowerShell)$', 'read-cap.mjs': '^Read$' };

import { foldRegistryRows, REMOVED_SCRIPTS } from '../scripts/lib/dispatch-equivalence.mjs';
const rows = foldRegistryRows(JSON.parse(fs.readFileSync(path.join(HOOKS, 'handlers.json'), 'utf8')));
const hooksJson = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'hooks-0.36.2.json'), 'utf8'));

// Flatten the frozen 0.36.2 hooks.json to the per-handler entries the registry must mirror.
function flatten() {
  const out = [];
  for (const [event, groups] of Object.entries(hooksJson.hooks)) {
    for (const g of groups) {
      for (const x of g.hooks) {
        if (REMOVED_SCRIPTS.some((s) => String(x.args[0]).endsWith('/' + s))) continue; // removed from the registry in 0.36.18
        out.push({ event, matcher: g.matcher, x });
      }
    }
  }
  return out;
}

test('row count equals the frozen 0.36.2 handler count, none missing, none extra', () => {
  const flat = flatten();
  assert.equal(rows.length, flat.length);
  assert.equal(rows.length, 78 - REMOVED_SCRIPTS.length - 1);
});

test('rows equal the frozen 0.36.2 entries field for field, in order', () => {
  const flat = flatten();
  flat.forEach(({ event, matcher, x }, i) => {
    const r = rows[i];
    const label = `row ${i} (${r && r.id})`;
    assert.equal(r.event, event, label);
    assert.equal(r.matcher, matcher, `${label} matcher`);
    assert.equal(x.type, 'command');
    assert.equal(x.command, 'node');
    assert.deepEqual(r.args, x.args.map((a) => (a.startsWith(PREFIX) ? a.slice(PREFIX.length) : a)), `${label} args`);
    assert.equal(r.timeout, x.timeout, `${label} timeout`);
    assert.equal(r.async, x.async, `${label} async`);
    assert.equal(r.if, x.if, `${label} if`);
  });
});

test('ids are unique and rows carry only known fields', () => {
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  const known = new Set(['id', 'event', 'matcher', 'args', 'timeout', 'async', 'if', 'group', 'updatesInputFor', 'isolate']);
  for (const r of rows) {
    assert.ok(typeof r.id === 'string' && r.id);
    for (const k of Object.keys(r)) assert.ok(known.has(k), `${r.id}: unknown field ${k}`);
  }
});

test('every SessionStart row has a group from the plan list; no other event has one', () => {
  for (const r of rows) {
    if (r.event === 'SessionStart') assert.ok(GROUPS.includes(r.group), `${r.id} group ${r.group}`);
    else assert.equal(r.group, undefined, `${r.id} must not carry a group`);
  }
  const rules = rows.filter((r) => r.group === 'rules').map((r) => r.args[0]).sort();
  assert.deepEqual(rules, ['checkpoint-trigger.mjs', 'git-brief.mjs', 'project-tier.mjs', 'read-dedupe.mjs', 'standing-rules.mjs']);
});

test('updatesInputFor is set on the three PreToolUse input rewriters and nowhere else', () => {
  for (const r of rows) {
    const want = r.event === 'PreToolUse' ? OWNERS[r.args[0]] : undefined;
    assert.equal(r.updatesInputFor, want, r.id);
  }
});

test('every script path exists', () => {
  for (const r of rows) {
    const p = path.join(HOOKS, r.args[0]);
    assert.ok(fs.existsSync(p), `${r.id}: missing ${r.args[0]}`);
  }
});
