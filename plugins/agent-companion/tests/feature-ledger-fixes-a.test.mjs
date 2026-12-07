// 0.35.0 fix round, leg F1a: one test per finding (resource_gate, guardrail, dialog queue, noop wakes, pr_wait, keep_warm, estimator dedupe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BENEFIT_FILTERS, projectTierGuardrail } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';

test('finding 1: resource_gate counts only grants that were blocked behind another run', () => {
  const f = BENEFIT_FILTERS.resource_gate_serialized;
  assert.equal(f({ waitedMs: 7, wait_ms: 7, waitedBy: {}, limiting: [] }), false);
  assert.equal(f({ waitedMs: 7, wait_ms: 7, waitedBy: { box: 7 }, limiting: ['box'] }), false); // the box-lease few-ms wait
  assert.equal(f({ waitedMs: 90000, wait_ms: 90000, waitedBy: { box: 90000 }, limiting: ['box'] }), true);
  assert.equal(f({ waitedMs: 1200, waitedBy: { ram: 700, box: 500 }, limiting: ['ram', 'box'] }), true); // waitedBy summed over resources
  assert.equal(f({ waitedMs: 5000, waitedBy: { box: 5000 }, limiting: [] }), false);
});

test('finding 2: guardrail counts a landed high-risk writer only when no reviewer of any kind ran for it', () => {
  const w = (id, extra = {}) => ({ session_id: 's1', at: '2026-12-01T10:00:00Z', tool_use_id: id, declared_role: 'writer', declared_risk: 'high', ...extra });
  const base = { spawns: [w('w1')] };
  assert.deepEqual(projectTierGuardrail(base), { high_risk_unreviewed: 1 });
  // a subagent's reviewer joined by caller_tool_use_id
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', caller_tool_use_id: 'w1' }] }).high_risk_unreviewed, 0);
  // the lead's reviewer (no caller) after the spawn, in the same session
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', caller_tool_use_id: null }] }).high_risk_unreviewed, 0);
  // a review before the spawn, or in another session, does not cover it
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T09:00:00Z' }, { session_id: 's2', at: '2026-12-01T12:00:00Z' }] }).high_risk_unreviewed, 1);
  // another writer's own reviewer is not a session-wide review
  assert.equal(projectTierGuardrail({ ...base, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', caller_tool_use_id: 'other' }] }).high_risk_unreviewed, 1);
  // an API review row
  assert.equal(projectTierGuardrail({ ...base, apiReviews: [{ session_id: 's1', at: '2026-12-01T12:00:00Z', route: 'api' }] }).high_risk_unreviewed, 0);
  // a writer that did not land is not counted
  assert.equal(projectTierGuardrail({ spawns: [w('w2', { landed: false }), w('w3', { denied: true })] }).high_risk_unreviewed, 0);
  // a ten-leg release reviewed once by the lead reads 0, not 10
  const legs = Array.from({ length: 10 }, (_, i) => w(`l${i}`, { self_review_expected: false }));
  assert.equal(projectTierGuardrail({ spawns: legs, reviewVerdicts: [{ session_id: 's1', at: '2026-12-01T20:00:00Z' }] }).high_risk_unreviewed, 0);
});
