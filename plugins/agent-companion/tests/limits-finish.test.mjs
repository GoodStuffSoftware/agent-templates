// The size in an allowance note follows the account's limit (0.36.21): the same units always name the same tokens and calls, and the
// calibrator says when a typed limit keeps a figure it just measured from counting. Account ids are invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { _resetPlanWeightsForTests, perCallPct, allowanceTokens, allowanceNoteText } from '../hooks/lib/plan-allowance.mjs';
import { typedLimitNotes } from '../scripts/calibrate-weights.mjs';

const uuidOf = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const A = uuidOf('a');
const OPTS = ['CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS', 'CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS'];
const near = (a, b, rel = 1e-9) => assert.ok(Math.abs(a - b) <= rel * Math.abs(b), `${a} is not within ${rel} of ${b}`);
const note = (pct, extra = {}) => allowanceNoteText({ pct, alias: 'sonnet', effort: 'high', root: 'R', agentId: 'a1', ...extra });

// userWeights: the user's plan-weights.json; option: weekly_limit_units; accounts: claude_accounts entries.
function scene({ userWeights = null, option = null, accounts = null } = {}) {
  const fx = makeFixture();
  const saved = Object.fromEntries(OPTS.map((k) => [k, process.env[k]]));
  for (const k of OPTS) delete process.env[k];
  mkdirSync(join(fx.dir, 'desktop'), { recursive: true });
  writeFileSync(join(fx.dir, 'desktop', 'config.json'), JSON.stringify({ lastKnownAccountUuid: A }));
  if (userWeights) { mkdirSync(join(fx.stateDir, 'config'), { recursive: true }); writeFileSync(join(fx.stateDir, 'config', 'plan-weights.json'), JSON.stringify(userWeights)); }
  if (option) process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = String(option);
  if (accounts) process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = JSON.stringify(accounts);
  _resetPlanWeightsForTests();
  return { fx, cleanup() { for (const k of OPTS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fx.cleanup(); _resetPlanWeightsForTests(); } };
}

test('allowance note at 28.6 units per 1%: unchanged', () => {
  const s = scene();
  try {
    assert.match(note(3), /3% of the weekly limit \(85\.8 units\), about 270 million tokens at sonnet\/high's usual mix\./);
    near(allowanceTokens(3, 'sonnet', 'high'), (3 / 0.00115) * 104728, 1e-6);
  } finally { s.cleanup(); }
});

test('allowance note at 21.6 units per 1%: the same percent is fewer units, so fewer tokens and calls; the same units name the same tokens', () => {
  const s = scene({ userWeights: { unitsPerPercent: { value: 21.6 } } });
  try {
    assert.match(note(3), /3% of the weekly limit \(64\.8 units\), about 210 million tokens at sonnet\/high's usual mix\./);
    near(allowanceTokens(3, 'sonnet', 'high'), (3 / 0.00115) * 104728 * (21.6 / 28.6), 1e-6);
    near(perCallPct('sonnet', 'high').pct, 0.00115 * (28.6 / 21.6), 1e-9);
    // 85.8 units is 3% at 28.6 and 85.8 / 21.6 percent at 21.6: the same tokens either way
    near(allowanceTokens(85.8 / 21.6, 'sonnet', 'high'), (3 / 0.00115) * 104728, 1e-6);
    // the rate given by the caller wins over the account in use; the calls figure follows it too
    near(allowanceTokens(3, 'sonnet', 'high', 28.6), (3 / 0.00115) * 104728, 1e-6);
    assert.match(note(3, { alias: 'sonnet', effort: 'max' }), /\(est\.\)/);
  } finally { s.cleanup(); }
});

test('a typed limit sets the size: 2860 typed with 21.6 measured names the same tokens as 28.6', () => {
  const s = scene({ userWeights: { unitsPerPercent: { value: 21.6 } }, option: 2860 });
  try {
    assert.match(note(3), /3% of the weekly limit \(85\.8 units at 28\.6 per 1%, typed rate\), about 270 million tokens at sonnet\/high's usual mix\./);
  } finally { s.cleanup(); }
  const s2 = scene({ userWeights: { unitsPerPercent: { value: 21.6 } }, accounts: [{ id: A, label: 'main', weekResetUtc: 'Fri 16:00', weeklyLimitUnits: 2160 }] });
  try {
    assert.match(note(3), /\(64\.8 units at 21\.6 per 1%, typed rate\), about 210 million tokens/);
  } finally { s2.cleanup(); }
});

test('a changed default figure moves the calls and tokens in step; a table without the basis counts as 28.6', () => {
  const s = scene({ userWeights: { perCall: { basisUnitsPerPercent: 30 } } });
  try {
    near(perCallPct('sonnet', 'high').pct, 0.00115 * (30 / 28.6), 1e-9);
    near(allowanceTokens(3, 'sonnet', 'high'), (3 / 0.00115) * 104728 * (28.6 / 30), 1e-6);
  } finally { s.cleanup(); }
  const s2 = scene({ userWeights: { perCall: { basisUnitsPerPercent: null, medianPct: { sonnet: { high: 0.002 } }, medianTokens: { sonnet: { high: 100000 } } } } });
  try {
    near(perCallPct('sonnet', 'high').pct, 0.002, 1e-9); // missing basis = 28.6 and the default figure is 28.6
    near(allowanceTokens(3, 'sonnet', 'high'), 1.5e8, 1e-9);
    near(allowanceTokens(3, 'sonnet', 'high', 14.3), 7.5e7, 1e-9); // half the limit, half the tokens
  } finally { s2.cleanup(); }
});

test('typedLimitNotes: one entry per account with a typed limit, compared with the NEW figure; none without one', () => {
  const patch = { unitsPerPercentByAccount: { [A]: { value: 21.6 } } };
  const s = scene({ accounts: [{ id: A, label: 'main', weekResetUtc: 'Fri 16:00', weeklyLimitUnits: 2860 }] });
  try {
    const n = typedLimitNotes(patch, A);
    assert.deepEqual(n.map((x) => [x.account, x.typedLimit, x.measuredLimit, x.measuredUnitsPerPercent, x.via]), [['aaaaaaaa', 2860, 2160, 21.6, 'account']]);
    // the default figure for the same account does not add a second entry
    assert.equal(typedLimitNotes({ ...patch, unitsPerPercent: { value: 25 } }, A).length, 1);
  } finally { s.cleanup(); }
  const s2 = scene({ option: 3000 });
  try {
    const n = typedLimitNotes({ unitsPerPercent: { value: 25 } }, null);
    assert.deepEqual(n.map((x) => [x.account, x.typedLimit, x.measuredLimit, x.via]), [[null, 3000, 2500, 'option']]);
  } finally { s2.cleanup(); }
  const s3 = scene({ accounts: [{ id: A, label: 'main', weekResetUtc: 'Fri 16:00' }] });
  try {
    assert.deepEqual(typedLimitNotes(patch, A), []);
    assert.deepEqual(typedLimitNotes({}, A), []);
  } finally { s3.cleanup(); }
});
