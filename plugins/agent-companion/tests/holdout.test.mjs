// Feature holdout (0.34.0, ADR 0010): assignment, eligibility, option resolution, the once-per-session telemetry row.
// Synthetic session ids and project names only; every fixture runs under its own temp home.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import {
  opt, resetSettingsHomeCache, setHoldoutSessionForTests, sessionHoldouts, stateRootPath, settingsHomePath, explainOption,
} from '../hooks/lib/context.mjs';
import { holdoutFraction, isHeldOut, eligibleFeatures, heldOutFeatures, HOLDOUT_SALT } from '../hooks/lib/holdout.mjs';
import { REGISTRY, registryProblems } from '../scripts/lib/feature-registry.mjs';

const OPT_KEYS = ['HOLDOUT_RATE', 'HOLDOUT_FEATURES', 'HOLDOUT_OVERRIDE_EXPLICIT', 'DELEGATION_GUARD', 'BREVITY', 'STANDING_RULES'];

function sandbox() {
  const fx = makeFixture();
  const saved = {};
  for (const k of OPT_KEYS) { saved[k] = process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`]; }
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
  const ids = eligibleFeatures().map((e) => e.id);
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

test('rate 0 means no holdouts, and a held-out session resolves the guard to its holdout mode', () => {
  const { done } = sandbox();
  try {
    const s = heldId('delegation_guard', 1);
    setHoldoutSessionForTests(s);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s), []);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '1';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.deepEqual(sessionHoldouts(s), [{ feature: 'delegation_guard', mode: 'warn' }]);
    assert.equal(opt('delegation_guard', 'warn'), 'warn');
    assert.equal(explainOption('delegation_guard').source, 'holdout', 'no explicit value, so the holdout applies');
  } finally { delete process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE; done(); }
});

test('an explicit setting is overridden only when the feature is listed in holdout_override_explicit', () => {
  const { done } = sandbox();
  try {
    const s = heldId('delegation_guard');
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5';
    process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD = 'block';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'block', 'human setting wins without consent');
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT = 'delegation_guard';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'warn', 'consent lets the holdout override');
    assert.equal(explainOption('delegation_guard').source, 'holdout');
    // The settings-home file is an explicit setting too.
    delete process.env.CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD;
    delete process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT;
    writeHome({ delegation_guard: 'block' });
    setHoldoutSessionForTests(s);
    assert.equal(opt('delegation_guard', 'warn'), 'block');
    // A kept session is untouched whatever the consent.
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT = 'delegation_guard';
    resetSettingsHomeCache(); setHoldoutSessionForTests(keptId('delegation_guard'));
    assert.equal(opt('delegation_guard', 'warn'), 'block');
  } finally {
    for (const k of ['HOLDOUT_RATE', 'DELEGATION_GUARD', 'HOLDOUT_OVERRIDE_EXPLICIT']) delete process.env[`CLAUDE_PLUGIN_OPTION_${k}`];
    done();
  }
});

test('an off holdout disables the feature switches but keeps telemetry options; features outside holdout_features stay on', () => {
  const { done } = sandbox();
  try {
    const s = heldId('brevity', 1);
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '1';
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES = 'brevity';
    resetSettingsHomeCache(); setHoldoutSessionForTests(s);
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

test('SessionStart writes one holdout row per held-out feature per session, injects nothing, and never repeats', () => {
  const { fx, done } = sandbox();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '1', CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES: 'delegation_guard,brevity' };
    const payload = { session_id: 'synthetic-session-rowtest', cwd: fx.dir, hook_event_name: 'SessionStart', source: 'startup' };
    const r1 = runHook('hooks/settings-journal.mjs', payload, { env });
    assert.equal(r1.status, 0);
    assert.ok(!/held out|holdout/i.test(r1.stdout || ''), 'no text about the holdout reaches the model');
    const file = join(stateRootPath(), 'telemetry', 'holdout.jsonl');
    assert.ok(existsSync(file));
    runHook('hooks/settings-journal.mjs', { ...payload, source: 'resume' }, { env });
    runHook('hooks/settings-journal.mjs', { ...payload, source: 'compact' }, { env });
    const rows = readJsonl(file);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.feature).sort(), ['brevity', 'delegation_guard']);
    for (const r of rows) {
      assert.equal(r.v, 1);
      assert.equal(r.session_id, 'synthetic-session-rowtest');
      assert.equal(r.mode, r.feature === 'brevity' ? 'off' : 'warn');
      assert.ok(Number.isFinite(Date.parse(r.at)));
      assert.deepEqual(Object.keys(r).sort(), ['at', 'feature', 'mode', 'project', 'session_id', 'v']);
    }
    // A subagent's start (same session) writes nothing more, and rate 0 writes nothing for a new session.
    runHook('hooks/settings-journal.mjs', { ...payload, agent_id: 'a1' }, { env });
    runHook('hooks/settings-journal.mjs', { ...payload, session_id: 'synthetic-session-zero' }, { env: { ...env, CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '0' } });
    assert.equal(readJsonl(file).length, 2);
  } finally { done(); }
});
