// Feature registry completeness (0.34.0): every option and every hook script maps to exactly one entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { declaredOptions } from '../hooks/lib/context.mjs';
import { REGISTRY, entriesForOption, entriesForHook, registryProblems } from '../scripts/lib/feature-registry.mjs';

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const hookFiles = () => readdirSync(HOOKS, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.mjs')).map((d) => d.name);

test('registry shape: ids unique, each entry has a saving or a benefit, safety is incidents only', () => {
  assert.deepEqual(registryProblems(), []);
});

test('every declared option maps to exactly one entry', () => {
  const unmapped = [];
  const multi = [];
  for (const { key } of declaredOptions()) {
    const hits = entriesForOption(key);
    if (hits.length === 0) unmapped.push(key);
    if (hits.length > 1) multi.push(`${key}: ${hits.map((h) => h.id).join(', ')}`);
  }
  assert.deepEqual(unmapped, [], 'unmapped options');
  assert.deepEqual(multi, [], 'options claimed twice');
});

test('every hook script maps to exactly one entry', () => {
  const unmapped = [];
  const multi = [];
  for (const f of hookFiles()) {
    const hits = entriesForHook(f);
    if (hits.length === 0) unmapped.push(f);
    if (hits.length > 1) multi.push(`${f}: ${hits.map((h) => h.id).join(', ')}`);
  }
  assert.deepEqual(unmapped, [], 'unmapped hooks');
  assert.deepEqual(multi, [], 'hooks claimed twice');
});

test('no entry lists a hook script or an option that does not exist', () => {
  const files = new Set(hookFiles());
  const stale = REGISTRY.flatMap((e) => e.hooks.filter((h) => !files.has(h)).map((h) => `${e.id}: ${h}`));
  assert.deepEqual(stale, []);
  const keys = declaredOptions().map((o) => o.key);
  const dead = REGISTRY.flatMap((e) => e.options.filter((p) => !keys.some((k) => entriesForOption(k, [{ options: [p] }]).length)).map((p) => `${e.id}: ${p}`));
  assert.deepEqual(dead, []);
});

test('a registry that breaks the rules is reported', () => {
  const bad = [
    { id: 'a', class: 'safety', options: [], hooks: [], guards: [], cost: 'deny', saving: { metric: 'x', method: 'estimator' }, benefit: null },
    { id: 'a', class: 'token', options: [], hooks: [], guards: [], cost: 'inject', infrastructure: true, saving: null, benefit: null },
  ];
  const p = registryProblems(bad).join('\n');
  assert.match(p, /duplicate id a/);
  assert.match(p, /safety is measured by incidents/);
  assert.match(p, /infrastructure may not inject/);
  assert.match(p, /needs a saving or a benefit/);
});
