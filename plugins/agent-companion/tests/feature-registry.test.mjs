// Feature registry completeness (0.34.0): every option and every hook script maps to exactly one entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { declaredOptions } from '../hooks/lib/context.mjs';
import { REGISTRY, BENEFIT_FILTER_KEYS, OUTCOME_NAMES, entriesForOption, entriesForHook, entryById, registryProblems, RETIRED_FEATURES, retiredFeatureOfHook, isRetiredFeature } from '../scripts/lib/feature-registry.mjs';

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
    if (retiredFeatureOfHook(f)) { if (hits.length) multi.push(`${f}: retired and current`); continue; } // a no-op stub left for a session that still calls it
    if (hits.length === 0) unmapped.push(f);
    if (hits.length > 1) multi.push(`${f}: ${hits.map((h) => h.id).join(', ')}`);
  }
  assert.deepEqual(unmapped, [], 'unmapped hooks');
  assert.deepEqual(multi, [], 'hooks claimed twice');
});


const PENDING_HOOKS = [];
test('no entry lists a hook script or an option that does not exist', () => {
  const files = new Set(hookFiles());
  const stale = REGISTRY.flatMap((e) => e.hooks.filter((h) => !files.has(h) && !PENDING_HOOKS.includes(h)).map((h) => `${e.id}: ${h}`));
  assert.deepEqual(stale, []);
  const keys = declaredOptions().map((o) => o.key);
  const dead = REGISTRY.flatMap((e) => e.options.filter((p) => !keys.some((k) => entriesForOption(k, [{ options: [p] }]).length)).map((p) => `${e.id}: ${p}`));
  assert.deepEqual(dead, []);
});

// The features of the 0.35.0 metric review (plan section 1) that are still in the registry, plus the split-out window_check. The review had 35;
// 0.36.18 removed four of them (memory_budget, compact_floor, mcp_failure, status_checks).
const REVIEWED = ['api_budget', 'artifact_watch', 'capacity_probe', 'checkpoint', 'coordinator_gate', 'daily_ops', 'git_brief', 'keep_warm',
  'knowledge_capture', 'knowledge_check', 'ladder_check', 'memory_vault', 'namegate', 'plan_allowance',
  'poll_guard', 'pr_wait', 'project_tier', 'question_dialog', 'read_cap', 'resource_gate', 'resume_guard', 'routine_pins', 'runaway',
  'scout_surface', 'self_review_parity', 'self_update', 'struggle_detector', 'telemetry'];
// Holdout features whose arm cannot be assigned yet (listed in the leg report): their metric is declared, the holdout is not.
const NO_ARM_YET = ['plan_allowance'];

test('every reviewed feature still in the registry has a metric spec or a proposed mark', () => {
  assert.equal(REVIEWED.length, 28);
  const missing = [];
  for (const id of REVIEWED) {
    const e = entryById(id);
    assert.ok(e, `${id} missing from the registry`);
    const hasSpec = e.proposed
      || e.infrastructure
      || e.benefit?.source
      || (e.saving?.method === 'estimator' && e.saving.estimator === id)
      || (e.saving?.method === 'holdout' && (e.holdout?.outcome || NO_ARM_YET.includes(id)));
    if (!hasSpec) missing.push(id);
  }
  assert.deepEqual(missing, []);
});

test('reclassifications: safety, infrastructure, window_check split', () => {
  for (const id of ['artifact_watch', 'ladder_check', 'resource_gate', 'routine_pins', 'self_update', 'window_check']) {
    const e = entryById(id);
    assert.equal(e.class, 'safety', id);
    assert.equal(e.saving, null, id);
    assert.equal(e.holdout, undefined, `${id} carries no holdout`);
    assert.ok(BENEFIT_FILTER_KEYS.includes(e.benefit.source.where), id);
  }
  assert.equal(entryById('routine_pins').benefit.source.file, 'telemetry/denials.jsonl');
  for (const id of ['daily_ops', 'memory_vault', 'telemetry']) assert.equal(entryById(id).infrastructure, true, id);
  assert.deepEqual(entryById('window_check').hooks, ['window-check.mjs']);
  assert.deepEqual(entryById('window_check').options, ['window_check']);
  assert.equal(entryById('status_checks'), null, 'status_checks was removed in 0.36.18');
});

test('estimator ids are the feature ids; proposed marks are as decided', () => {
  for (const id of ['keep_warm', 'coordinator_gate', 'pr_wait', 'namegate', 'api_budget', 'read_cap', 'project_tier']) {
    assert.equal(entryById(id).saving.method, 'estimator');
    assert.equal(entryById(id).saving.estimator, id);
  }
  const marks = Object.fromEntries(REGISTRY.filter((e) => e.proposed).map((e) => [e.id, e.proposed]));
  assert.deepEqual(marks, { runaway: 'merge:plan_allowance', resume_guard: 'deprecate', capacity_probe: 'merge:resource_gate' });
});

test('every holdout differs from its option default; the holdout set is as declared', () => {
  const decl = new Map(declaredOptions().map((o) => [o.key, o.default]));
  assert.deepEqual(registryProblems(REGISTRY, { defaults: decl }), []);
  const held = REGISTRY.filter((e) => e.holdout).map((e) => e.id).sort();
  for (const id of held) assert.ok(decl.has(id), `${id}: the held-out option must exist in the manifest`);
  for (const id of ['checkpoint', 'git_brief', 'knowledge_capture', 'knowledge_check', 'poll_guard', 'question_dialog', 'self_review_parity', 'struggle_detector']) {
    assert.ok(held.includes(id), `${id} has a holdout`);
    assert.ok(entryById(id).holdout.outcome, `${id} has an outcome`);
  }
  for (const id of NO_ARM_YET) assert.equal(entryById(id).holdout, undefined, id);
  assert.deepEqual(entryById('self_review_parity').holdout, { mode: 'off', outcome: { counter: 'review_fix', unitsPer: 1 } });
});

test('exported constants', () => {
  assert.deepEqual(BENEFIT_FILTER_KEYS, ['artifact_watch_repaired', 'ladder_caught', 'oss_watch_adopted', 'resource_gate_serialized', 'routine_pin_denied', 'self_update_recovered', 'window_check_resolved']);
  assert.deepEqual(OUTCOME_NAMES, ['git_state_calls', 'noop_wakes', 'post_compact_rereads', 'memory_file_reads', 'dialog_queue_minutes', 'review_fix', 'redo_followons', 'corrections', 'allowance_overrun']);
});

// ---- validation failing cases -------------------------------------------------------------------------------
const tok = (extra) => ({ id: 'a', class: 'token', options: [], hooks: [], guards: [], cost: 'inject', saving: { metric: 'x', method: 'none' }, benefit: null, ...extra });
const saf = (extra) => ({ id: 's', class: 'safety', options: [], hooks: [], guards: [], cost: 'deny', saving: null, benefit: { metric: 'b', method: 'observed' }, ...extra });
const problems = (reg, o) => registryProblems(reg, o).join('\n');

test('validation: benefit.source shape and filter key', () => {
  const ok = { metric: 'b', method: 'observed', source: { file: 'telemetry/ladder-check.jsonl', where: 'ladder_caught' } };
  assert.deepEqual(registryProblems([saf({ benefit: ok })]), []);
  assert.match(problems([saf({ benefit: { ...ok, source: { file: 'telemetry/ladder-check.jsonl', where: 'nope' } } })]), /not a filter key/);
  assert.match(problems([saf({ benefit: { ...ok, source: { file: 'x.jsonl', where: 'ladder_caught' } } })]), /benefit\.source\.file must be/);
  assert.match(problems([saf({ benefit: { ...ok, source: { file: '/etc/telemetry/x.jsonl', where: 'ladder_caught' } } })]), /benefit\.source\.file must be/);
  assert.match(problems([saf({ benefit: { ...ok, source: 'telemetry/x.jsonl' } })]), /benefit\.source\.file must be/);
  assert.match(problems([saf({ benefit: { ...ok, source: { file: 'telemetry/x.jsonl' } } })]), /benefit\.source\.file must be/);
});

test('validation: holdout outcome counter and unitsPer', () => {
  const h = (outcome) => tok({ holdout: { mode: 'off', outcome } });
  assert.deepEqual(registryProblems([h({ counter: 'noop_wakes', unitsPer: 0.13 })]), []);
  assert.match(problems([h({ counter: 'bogus', unitsPer: 1 })]), /not in OUTCOME_NAMES/);
  assert.match(problems([h({ counter: 'noop_wakes', unitsPer: 0 })]), /unitsPer must be a positive number/);
  assert.match(problems([h({ counter: 'noop_wakes', unitsPer: -1 })]), /unitsPer must be a positive number/);
  assert.match(problems([h({ counter: 'noop_wakes', unitsPer: '1' })]), /unitsPer must be a positive number/);
  assert.match(problems([h({ counter: 'noop_wakes' })]), /unitsPer must be a positive number/);
  assert.match(problems([h(null)]), /not in OUTCOME_NAMES/);
});

test('validation: estimator id must be the feature id', () => {
  assert.deepEqual(registryProblems([tok({ saving: { metric: 'x', method: 'estimator', estimator: 'a' } })]), []);
  assert.match(problems([tok({ saving: { metric: 'x', method: 'estimator', estimator: 'other' } })]), /estimator id must equal the feature id/);
  assert.match(problems([tok({ saving: { metric: 'x', method: 'holdout', estimator: 'a' } })]), /estimator id must equal the feature id/);
});

test('validation: proposed mark and its merge target', () => {
  const reg = (p) => [tok({ id: 'a', proposed: p }), tok({ id: 'b' })];
  assert.deepEqual(registryProblems(reg('deprecate')), []);
  assert.deepEqual(registryProblems(reg('merge:b')), []);
  assert.match(problems(reg('remove')), /proposed must be deprecate or merge/);
  assert.match(problems(reg('merge:')), /proposed must be deprecate or merge/);
  assert.match(problems(reg('merge:B')), /proposed must be deprecate or merge/);
  assert.match(problems(reg('merge:missing')), /merge target missing is not another feature/);
  assert.match(problems(reg('merge:a')), /merge target a is not another feature/);
  assert.match(problems(reg(true)), /proposed must be deprecate or merge/);
});

test('validation: a safety entry carries no holdout', () => {
  assert.match(problems([saf({ holdout: { mode: 'off' } })]), /safety entry carries no holdout/);
});

test('validation: holdout mode must differ from the option default', () => {
  const reg = [tok({ id: 'f', holdout: { mode: 'off' } })];
  assert.deepEqual(registryProblems(reg, { defaults: { f: true } }), []);
  assert.match(problems(reg, { defaults: { f: false } }), /equals the option default/);
  assert.match(problems(reg, { defaults: new Map([['f', 'off']]) }), /equals the option default/);
  const step = [tok({ id: 'f', holdout: { mode: 'step' } })];
  assert.deepEqual(registryProblems(step, { defaults: { f: 'block' } }), []);
  assert.deepEqual(registryProblems(step, { defaults: { f: 'warn' } }), []);
  assert.match(problems(step, { defaults: { f: 'off' } }), /equals the option default/);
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

test('0.36.0 entries: code_index and lesson_recall are held out, code_store is infrastructure', () => {
  const ci = entryById('code_index');
  assert.equal(ci.class, 'token');
  assert.deepEqual(ci.options, ['code_index', 'code_index_projects', 'code_index_budget_tokens', 'code_index_read_narrow']);
  assert.deepEqual(ci.hooks, []);
  assert.equal(ci.cost, 'inject');
  assert.equal(ci.saving.method, 'holdout');
  assert.equal(ci.holdout.mode, 'off');
  const lr = entryById('lesson_recall');
  assert.deepEqual(lr.options, ['lesson_recall*']);
  assert.deepEqual(lr.hooks, ['lesson-recall.mjs']);
  assert.equal(lr.cost, 'inject');
  assert.equal(lr.saving.method, 'holdout');
  assert.equal(lr.holdout.mode, 'off');
  const cs = entryById('code_store');
  assert.equal(cs.infrastructure, true);
  assert.equal(cs.cost, 'none');
  assert.equal(cs.saving.method, 'none');
  assert.equal(cs.holdout, undefined, 'code_store is never held out');
  assert.deepEqual(cs.hooks, ['code-store.mjs']);
  assert.deepEqual(cs.options, ['code_store', 'code_store_roots', 'code_store_excludes', 'transcript_store', 'transcript_store_keep_days']);
});

test('0.36.0 options ship off; code_index and lesson_recall are in the default holdout list', () => {
  const decl = new Map(declaredOptions().map((o) => [o.key, o.default]));
  for (const k of ['code_store', 'transcript_store', 'code_index', 'code_index_read_narrow', 'lesson_recall']) assert.equal(decl.get(k), false, k);
  assert.equal(decl.get('transcript_store_keep_days'), 0);
  assert.equal(decl.get('code_index_budget_tokens'), 1500);
  for (const k of ['code_store_roots', 'code_store_excludes', 'code_index_projects']) assert.equal(decl.get(k), '', k);
  const list = decl.get('holdout_features').split(',');
  assert.ok(list.includes('code_index') && list.includes('lesson_recall'));
  assert.ok(!list.includes('code_store'));
  assert.deepEqual(registryProblems(REGISTRY, { defaults: decl }), []);
});

test('shippedOff exempts only the equals-default check', () => {
  const reg = [{ id: 'f', class: 'token', options: [], hooks: [], guards: [], cost: 'inject', saving: { metric: 'x', method: 'none' }, benefit: null, holdout: { mode: 'off', shippedOff: true } }];
  assert.deepEqual(registryProblems(reg, { defaults: { f: false } }), []);
  reg[0].holdout = { mode: 'off' };
  assert.match(registryProblems(reg, { defaults: { f: false } }).join(), /equals the option default/);
});

// ---- 0.36.18: the four removed features --------------------------------------------------------------------------

test('removed features: gone from the registry, kept as retired ids, and nothing else claims their hooks', () => {
  assert.deepEqual(RETIRED_FEATURES.map((e) => e.id).sort(), ['code_graph', 'compact_floor', 'mcp_failure', 'memory_brief', 'memory_budget', 'read_budget', 'redo_alert', 'session_signals', 'status_checks', 'writer_split']);
  for (const e of RETIRED_FEATURES) {
    assert.equal(entryById(e.id), null, `${e.id} is not a current feature`);
    assert.ok(isRetiredFeature(e.id), e.id);
    for (const h of e.hooks) assert.deepEqual(entriesForHook(h), [], `${h} belongs to no current feature`);
  }
  assert.equal(isRetiredFeature('window_check'), false);
  assert.equal(retiredFeatureOfHook('chip-check.mjs'), 'status_checks');
  assert.equal(retiredFeatureOfHook('window-check.mjs'), null);
  assert.ok(!REGISTRY.some((e) => e.id === 'window_check' && e.benefit.source.file !== 'telemetry/status-checks.jsonl'), 'window_check keeps the status-checks log');
});

test('options that outlive the removed features belong to the feature whose code reads them', () => {
  assert.deepEqual(entriesForOption('memory_budget_tokens').map((e) => e.id), ['memory_vault']); // scripts/checks.mjs
  assert.deepEqual(entriesForOption('compact_window_drift_pct').map((e) => e.id), ['scout_surface']); // scripts/detect.mjs
  assert.deepEqual(entriesForOption('coverage_partial_ratio').map((e) => e.id), ['telemetry']); // scripts/checks.mjs, scripts/detect.mjs
  for (const o of ['live_sessions', 'related_repos', 'overdue_worker_minutes']) assert.deepEqual(entriesForOption(o).map((e) => e.id), ['resource_gate'], o); // hooks/advisory-b.mjs
  assert.deepEqual(entriesForOption('catchup_note'), [], 'catchup_note belongs to no feature');
  for (const o of ['memory_budget', 'main_compact_floor_tokens', 'mcp_failure_hint', 'chip_check', 'publish_check']) assert.deepEqual(entriesForOption(o), [], `${o} belongs to no feature`);
  assert.deepEqual(entriesForOption('window_check').map((e) => e.id), ['window_check']);
});

test('the prompt-cache bridge module belongs to keep_warm (it was in the compact-floor file before 0.36.18)', () => {
  assert.deepEqual(entriesForHook('prompt-cache-bridge.mjs').map((e) => e.id), ['keep_warm']);
});
