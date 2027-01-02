// Feature holdout (0.34.0, ADR 0010): assignment, eligibility, option resolution, the once-per-session telemetry row.
// Synthetic session ids and project names only; every fixture runs under its own temp home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import {
  opt, resetSettingsHomeCache, setHoldoutSessionForTests, sessionHoldouts, stateRootPath, settingsHomePath, explainOption, HOLDOUT_FEATURES_FALLBACK,
} from '../hooks/lib/context.mjs';
import { holdoutFraction, isHeldOut, eligibleFeatures, heldOutFeatures, holdoutChange, clampRate, HOLDOUT_SALT } from '../hooks/lib/holdout.mjs';
import { REGISTRY, registryProblems } from '../scripts/lib/feature-registry.mjs';

const OPT_KEYS = ['HOLDOUT_RATE', 'HOLDOUT_FEATURES', 'HOLDOUT_OVERRIDE_EXPLICIT', 'DELEGATION_GUARD', 'BREVITY', 'STANDING_RULES'];

function sandbox() {
  const fx = makeFixture();
  const saved = {};
  for (const k of OPT_KEYS) { saved[k] = process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; }
  // Pin the list to the original starting set: these tests exercise the guard; the shipped default list is asserted separately.
  process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES = 'delegation_guard';
  resetSettingsHomeCache();
  return {
    fx,
    done() {
      setHoldoutSessionForTests(null);
      for (const k of OPT_KEYS) { if (saved[k] === undefined) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; else process.env[`CLAUDE_PLUGIN_OPTION_${k}`] = saved[k]; }
      resetSettingsHomeCache();
      fx.cleanup();
    },
  };
}

const writeHome = (obj) => {
  mkdirSync(join(stateRootPath(), 'config'), { recursive: true });
  writeFileSync(settingsHomePath(), JSON.stringify(obj));
  resetSettingsHomeCache();
};
const sid = (i) => `synthetic-session-${i}`;
// A session id held out for `feature` at rate 0.5, found by search (deterministic).
const heldId = (feature, rate = 0.5) => { for (let i = 0; i < 1000; i += 1) if (isHeldOut(sid(i), feature, rate)) return sid(i); throw new Error('none'); };
const keptId = (feature, rate = 0.5) => { for (let i = 0; i < 1000; i += 1) if (!isHeldOut(sid(i), feature, rate)) return sid(i); throw new Error('none'); };

test('assignment is deterministic and uses the fixed salt', () => {
  assert.equal(HOLDOUT_SALT, 'ac-holdout-v1');
  for (let i = 0; i < 50; i += 1) assert.equal(holdoutFraction(sid(i), 'brevity'), holdoutFraction(sid(i), 'brevity'));
  assert.notEqual(holdoutFraction(sid(1), 'brevity'), holdoutFraction(sid(1), 'standing_rules'), 'features are assigned independently');
  const f = holdoutFraction(sid(1), 'brevity');
  assert.ok(f >= 0 && f < 1);
});

test('across 10,000 synthetic ids the held-out share is within 1 point of 5%', () => {
  let held = 0;
  for (let i = 0; i < 10000; i += 1) if (isHeldOut(`synthetic-${i}`, 'delegation_guard', 0.05)) held += 1;
  assert.ok(Math.abs(held / 10000 - 0.05) <= 0.01, `held share ${held / 100}%`);
});

test('safety, infrastructure and mode-less entries are never eligible, and the registry rejects such a holdout', () => {
  const ids = eligibleFeatures(REGISTRY).map((e) => e.id);
  assert.ok(ids.includes('delegation_guard'));
  for (const e of REGISTRY) {
    if (e.class === 'safety' || e.infrastructure || !e.holdout) assert.ok(!ids.includes(e.id), `${e.id} must not be eligible`);
  }
  assert.ok(REGISTRY.filter((e) => e.class === 'safety').length > 0);
  // Even a safety entry forced into the holdout list is skipped, and a registry carrying one is reported.
  const bad = [{ id: 'guard_x', class: 'safety', options: [], hooks: [], guards: [], cost: 'deny', holdout: { mode: 'off' }, saving: null, benefit: { metric: 'm', method: 'observed' } }];
  assert.deepEqual(heldOutFeatures('s', 1, ['guard_x'], bad), []);
  assert.match(registryProblems(bad).join('\n'), /only a token, non-infrastructure feature may carry a holdout/);
});

test('the step-down value always differs from the base, and a base already at the floor has none', () => {
  const guard = REGISTRY.find((e) => e.id === 'delegation_guard');
  const spec = { type: 'string', default: 'warn' };
  assert.deepEqual(holdoutChange(guard, 'delegation_guard', spec, 'block'), { base: 'block', mode: 'warn' });
  assert.deepEqual(holdoutChange(guard, 'delegation_guard', spec, 'warn'), { base: 'warn', mode: 'off' });
  assert.deepEqual(holdoutChange(guard, 'delegation_guard', spec, undefined), { base: 'warn', mode: 'off' }, 'unset = the declared default');
  assert.deepEqual(holdoutChange(guard, 'delegation_guard', spec, ''), { base: 'warn', mode: 'off' }, 'empty = the declared default');
  assert.deepEqual(holdoutChange(guard, 'delegation_guard', spec, 'true'), { base: 'warn', mode: 'off' }, 'legacy true reads as warn');
  for (const off of ['off', 'false', 'none', 'disabled']) assert.equal(holdoutChange(guard, 'delegation_guard', spec, off), null, off);
  // A single-value (off) feature: eligible only when it is currently on.
  const brev = REGISTRY.find((e) => e.id === 'brevity');
  assert.deepEqual(holdoutChange(brev, 'brevity', { type: 'boolean', default: true }, undefined), { base: 'true', mode: 'false' });
  assert.equal(holdoutChange(brev, 'brevity', { type: 'boolean', default: true }, 'false'), null);
  assert.equal(holdoutChange(brev, 'brevity_telemetry', { type: 'boolean', default: true }, undefined), null);
});

test('shipped defaults: rate 0.10, the 11 listed features, self_review_parity declared on', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig ?? JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).options;
  assert.equal(m.holdout_rate.default, 0.1);
  const list = m.holdout_features.default.split(',');
  assert.equal(list.length, 11);
  // self_review_parity is left out on purpose: its trial would mix with the per-spawn hold-out (self_review_holdout_rate).
  for (const e of REGISTRY.filter((x) => x.holdout && x.id !== 'self_review_parity')) assert.ok(list.includes(e.id), e.id);
  assert.ok(!list.includes('self_review_parity'));
  for (const f of ['checkpoint', 'git_brief', 'knowledge_capture', 'knowledge_check', 'poll_guard', 'question_dialog', 'struggle_detector']) assert.ok(list.includes(f), f);
  assert.equal(m.self_review_parity.type, 'boolean');
  assert.equal(m.self_review_parity.default, true);
});

// The list a session falls back to with no holdout_features set (hooks/lib/context.mjs) and the manifest default are two copies of one list;
// (writer_split was once on only one of them, so no session was ever held out of it by default.)
test('the fallback holdout_features list in context.mjs is the manifest default, id for id', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig ?? JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).options;
  const shipped = m.holdout_features.default.split(',');
  const fallback = HOLDOUT_FEATURES_FALLBACK.split(',');
  assert.deepEqual(fallback, shipped);
  assert.equal(new Set(fallback).size, fallback.length, 'no id twice');
  assert.ok(!fallback.includes('writer_split'), 'retired in 0.36.22');
});

test('every default holdout_features id is a registry entry with a holdout whose mode differs from the option default', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  const list = m.holdout_features.default.split(',');
  const defaults = new Map(list.filter((id) => m[id]).map((id) => [id, m[id].default]));
  for (const id of list) {
    const e = REGISTRY.find((x) => x.id === id);
    assert.ok(e && e.holdout, `${id}: a registry entry with a holdout block`);
    assert.equal(e.class, 'token', `${id}: safety entries never carry a holdout`);
  }
  assert.deepEqual(registryProblems(REGISTRY, { defaults }), [], 'no holdout mode equals its option default');
  for (const id of ['plan_allowance']) assert.ok(!list.includes(id), `${id} has no holdout`);
  assert.deepEqual(REGISTRY.filter((x) => x.holdout && !list.includes(x.id)).map((x) => x.id), ['self_review_parity'], 'every other registry holdout is in the default list');
});

test('holdout_rate is clamped to [0, 0.5]', () => {
  assert.equal(clampRate(5), 0.5);
  assert.equal(clampRate(1), 0.5);
  assert.equal(clampRate(0.05), 0.05);
  assert.equal(clampRate(-1), 0);
  assert.equal(clampRate('x'), 0);
  const { done } = sandbox();
  try {
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '1';
    resetSettingsHomeCache();
    // At rate 1 (clamped to 0.5) some sessions are not held out: they are control, never all holdout.
    const k = keptId('delegation_guard');
    setHoldoutSessionForTests(k);
    assert.deepEqual(sessionHoldouts(k), [{ feature: 'delegation_guard', arm: 'control', base: 'warn', mode: 'warn' }]);
    assert.equal(opt('delegation_guard', 'warn'), 'warn');
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE; done(); }
});

test('rate 0 means no holdouts; a default install held out runs warn -> off', () => {
  const { done } = sandbox();
  try {
    const s = heldId('delegation_guard', 0.5);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s), []);
    assert.equal(opt('delegation_guard', 'warn'), 'warn');
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s), [{ feature: 'delegation_guard', arm: 'holdout', base: 'warn', mode: 'off' }]);
    assert.equal(opt('delegation_guard', 'warn'), 'off', 'the held-out value differs from the default');
    assert.equal(explainOption('delegation_guard').source, 'holdout');
    // An explicit empty setting reads as unset, so it counts as default and is held out too.
    process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD = '';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'off');
  } finally { for (const k of ['HOLDOUT_RATE', 'DELEGATION_GUARD']) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; done(); }
});

test('an explicit setting is overridden only with consent (block -> warn); without consent there is no row and no override', () => {
  const { done } = sandbox();
  try {
    const s = heldId('delegation_guard');
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5';
    process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD = 'block';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'block', 'human setting wins without consent');
    assert.deepEqual(sessionHoldouts(s), [], 'not eligible, so no row');
    assert.equal(explainOption('delegation_guard').source, 'env');
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT = 'delegation_guard';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'warn', 'consent lets the holdout step block down to warn');
    assert.deepEqual(sessionHoldouts(s), [{ feature: 'delegation_guard', arm: 'holdout', base: 'block', mode: 'warn' }]);
    assert.equal(explainOption('delegation_guard').source, 'holdout');
    // The settings-home file is an explicit setting too.
    delete process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD;
    delete process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT;
    writeHome({ delegation_guard: 'block' });
    setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'block');
    assert.deepEqual(sessionHoldouts(s), []);
    // An unassigned session with consent is a control: a row, and nothing changes.
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT = 'delegation_guard';
    const k = keptId('delegation_guard');
    resetSettingsHomeCache(); setHoldoutSessionForTests(k);
    assert.equal(opt('delegation_guard', 'warn'), 'block');
    assert.deepEqual(sessionHoldouts(k), [{ feature: 'delegation_guard', arm: 'control', base: 'block', mode: 'block' }]);
    // Base already off (explicit, with consent): nothing to step down to, so not eligible.
    process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD = 'off';
    writeHome({});
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'off');
    assert.deepEqual(sessionHoldouts(s), []);
  } finally {
    for (const k of ['HOLDOUT_RATE', 'DELEGATION_GUARD', 'HOLDOUT_OVERRIDE_EXPLICIT']) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`];
    done();
  }
});

test('an off holdout disables the feature switches but keeps telemetry options; features outside holdout_features stay on', () => {
  const { done } = sandbox();
  try {
    const s = heldId('brevity', 0.5);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5';
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES = 'brevity';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s), [{ feature: 'brevity', arm: 'holdout', base: 'true', mode: 'false' }]);
    assert.equal(opt('brevity', true), false);
    assert.equal(opt('brevity_peer', true), false);
    assert.equal(opt('brevity_telemetry', true), true, 'the arm stays measurable');
    assert.equal(opt('standing_rules', true), true, 'not listed: stays on');
    assert.equal(opt('delegation_guard', 'warn'), 'warn');
    // No session id known (a script, not a hook): nothing is held out.
    setHoldoutSessionForTests(null);
    assert.equal(opt('brevity', true), true);
  } finally {
    for (const k of ['HOLDOUT_RATE', 'HOLDOUT_FEATURES']) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`];
    done();
  }
});

test('SessionStart writes one v:2 row per eligible feature per session, injects nothing, and never repeats', () => {
  const { fx, done } = sandbox();
  try {
    const held = heldId('delegation_guard');
    const kept = keptId('delegation_guard');
    const env = { CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '0.5', CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES: 'delegation_guard' };
    const payload = { session_id: held, cwd: fx.dir, hook_event_name: 'SessionStart', source: 'startup' };
    const r1 = runHook('hooks/settings-journal.mjs', payload, { env });
    assert.equal(r1.status, 0);
    assert.ok(!/held out|holdout/i.test(r1.stdout || ''), 'no text about the holdout reaches the model');
    const file = join(stateRootPath(), 'telemetry', 'holdout.jsonl');
    assert.ok(existsSync(file));
    runHook('hooks/settings-journal.mjs', { ...payload, source: 'resume' }, { env });
    runHook('hooks/settings-journal.mjs', { ...payload, source: 'compact' }, { env });
    runHook('hooks/settings-journal.mjs', { ...payload, session_id: kept }, { env });
    const rows = readJsonl(file);
    assert.equal(rows.length, 2);
    const h = rows.find((r) => r.session_id === held);
    const c = rows.find((r) => r.session_id === kept);
    assert.deepEqual([h.arm, h.base, h.mode], ['holdout', 'warn', 'off']);
    assert.deepEqual([c.arm, c.base, c.mode], ['control', 'warn', 'warn']);
    for (const r of rows) {
      assert.equal(r.v, 2);
      assert.equal(r.feature, 'delegation_guard');
      assert.ok(Number.isFinite(Date.parse(r.at)));
      assert.deepEqual(Object.keys(r).sort(), ['arm', 'at', 'base', 'feature', 'features', 'mode', 'persisted', 'project', 'rate', 'rev', 'session_id', 'v']); // rev: the revision stamp of the hook that applied the arm; rate, features, persisted: the hold-out settings in force
      assert.deepEqual([r.rate, r.features, r.persisted], [0.5, ['delegation_guard'], false], 'set by the environment alone: not the saved configuration');
    }
    // A subagent's start (same session) writes nothing more; rate 0 writes nothing; an explicit setting without
    // consent writes nothing.
    runHook('hooks/settings-journal.mjs', { ...payload, agent_id: 'a1' }, { env });
    runHook('hooks/settings-journal.mjs', { ...payload, session_id: 'synthetic-session-zero' }, { env: { ...env, CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '0' } });
    runHook('hooks/settings-journal.mjs', { ...payload, session_id: 'synthetic-session-explicit' }, { env: { ...env, CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD: 'block' } });
    assert.equal(readJsonl(file).length, 2);
    // The saved configuration gives the same settings: persisted. A listed name the registry does not know is not recorded.
    writeHome({ holdout_rate: 0.5, holdout_features: 'delegation_guard,made_up_name' });
    runHook('hooks/settings-journal.mjs', { ...payload, session_id: 'synthetic-session-saved' }, { env });
    const last = readJsonl(file).at(-1);
    assert.deepEqual([last.session_id, last.features, last.persisted], ['synthetic-session-saved', ['delegation_guard'], true]);
  } finally { done(); }
});

test('a missing or broken registry fails open: context.mjs still loads, options resolve, holdouts are off', () => {
  const root = mkdtempSync(join(realTmpdir(), `ac-holdout-fo-${process.pid}-`));
  try {
    const src = join(PLUGIN_ROOT);
    cpSync(join(src, 'hooks'), join(root, 'hooks'), { recursive: true });
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    cpSync(join(src, '.claude-plugin', 'plugin.json'), join(root, '.claude-plugin', 'plugin.json'));
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    const probe = join(root, 'probe.mjs');
    writeFileSync(probe, [
      `import { opt, sessionHoldouts, setHoldoutSessionForTests } from ${JSON.stringify(pathToFileURL(join(root, 'hooks', 'lib', 'context.mjs')).href)};`,
      `setHoldoutSessionForTests(process.argv[2]);`,
      `console.log(JSON.stringify({ guard: opt('delegation_guard', 'warn'), held: sessionHoldouts(process.argv[2]) }));`,
    ].join('\n'));
    const s = heldId('delegation_guard');
    for (const variant of ['missing', 'broken']) {
      if (variant === 'broken') writeFileSync(join(root, 'scripts', 'lib', 'feature-registry.mjs'), 'export const REGISTRY = ;;; not javascript');
      const res = spawnSync(process.execPath, [probe, s], { windowsHide: true, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '0.5' } });
      assert.equal(res.status, 0, `${variant}: ${res.stderr}`);
      assert.deepEqual(JSON.parse(res.stdout), { guard: 'warn', held: [] }, variant);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a saved holdout_features list that still names a retired feature is accepted: no error, no effect on the others', () => {
  const { done } = sandbox();
  try {
    const s = heldId('brevity', 0.5);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5';
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES = 'redo_alert,brevity';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s).map((h) => h.feature), ['brevity']);
    assert.equal(opt('redo_alert', true), true, 'an old explicit value changes nothing');
  } finally {
    for (const k of ['HOLDOUT_RATE', 'HOLDOUT_FEATURES']) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`];
    done();
  }
});
