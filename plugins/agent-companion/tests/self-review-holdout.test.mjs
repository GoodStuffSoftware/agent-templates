// The per-spawn self-review hold-out (self_review_holdout_rate): the arm, the exclusions, the appended text and the row.
import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import { selfReviewArm, holdoutFraction } from '../hooks/lib/holdout.mjs';
import { SELF_REVIEW_HELD_TEXT } from '../hooks/lib/self-review.mjs';

const BASE = {
  rate: 0.5, sessionId: 's', toolUseId: 't', writer: true, planLeg: false, reviewLead: false,
  type: 'bounded-feature', consequence: null, risk: null, tier: 'risk', expected: true,
};
const arm = (over) => selfReviewArm({ ...BASE, ...over })?.arm;

test('rate 0, a negative rate or a non-number is off; the rate is clamped to 0.5', () => {
  for (const rate of [0, -1, 'x', undefined]) assert.equal(selfReviewArm({ ...BASE, rate }), null);
  assert.equal(selfReviewArm({ ...BASE, rate: 0.9 }).rate, 0.5);
});

test('the arm is the shared hash of session and tool use, about half at 0.5', () => {
  let held = 0;
  for (let i = 0; i < 10000; i += 1) {
    const a = arm({ sessionId: `s${i % 7}`, toolUseId: `toolu-${i}` });
    assert.equal(a, holdoutFraction(`s${i % 7}:toolu-${i}`, 'self_review_risk') < 0.5 ? 'held' : 'control');
    if (a === 'held') held += 1;
  }
  assert.ok(held > 4800 && held < 5200, String(held));
});

test('each exclusion is named', () => {
  const cases = [
    [{ writer: false }, 'non-writer'], [{ planLeg: true }, 'plan-leg'], [{ reviewLead: true }, 'review-lead'],
    [{ type: 'critical-change' }, 'critical-change'], [{ type: 'novel-design' }, 'novel-design'],
    [{ consequence: 'critical' }, 'consequence-critical'], [{ risk: 'high' }, 'risk-high'],
    [{ tier: 'gates' }, 'tier-gates'], [{ expected: false }, 'no-protocol'], [{ expected: null }, 'no-protocol'],
    [{ toolUseId: undefined }, 'no-id'],
  ];
  for (const [over, why] of cases) assert.equal(arm(over), `excluded:${why}`);
});

// ---- the hook itself -------------------------------------------------------------------------------------------------
const toolUseFor = (sid, held) => {
  for (let i = 0; i < 1000; i += 1) {
    if ((holdoutFraction(`${sid}:toolu-${i}`, 'self_review_risk') < 0.5) === held) return `toolu-${i}`;
  }
  throw new Error('no tool use id');
};

function spawn({ held = true, rate = '0.5', prompt = 'TYPE: bounded-feature\nadd the flag', agent = 'ac-sonnet-medium', tiers = null } = {}) {
  const fx = makeFixture();
  try {
    if (tiers) { mkdirSync(join(fx.stateDir, 'config'), { recursive: true }); writeFileSync(join(fx.stateDir, 'config', 'project-tiers.json'), JSON.stringify(tiers)); }
    const projDir = join(fx.dir, 'projects', 'proj');
    mkdirSync(projDir, { recursive: true });
    const sid = 'sr-holdout';
    const transcript = join(projDir, `${sid}.jsonl`);
    writeFileSync(transcript, '');
    const res = runHook('hooks/spawn-guard.mjs', {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, tool_use_id: toolUseFor(sid, held), cwd: fx.dir,
      transcript_path: transcript, tool_input: { subagent_type: `agent-companion:${agent}`, run_in_background: true, prompt },
    }, {
      env: {
        CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
        CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50', CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off',
        ...(rate === null ? {} : { CLAUDE_PLUGIN_OPTION_SELF_REVIEW_HOLDOUT_RATE: rate }),
      },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = res.json?.hookSpecificOutput || {};
    const file = join(fx.stateDir, 'telemetry', 'spawns.jsonl');
    return { prompt: out.updatedInput?.prompt ?? '', row: existsSync(file) ? readJsonl(file).at(-1) : null };
  } finally { fx.cleanup(); }
}
const MARK = SELF_REVIEW_HELD_TEXT.trim();

test('off by default and at 0: no text and no new row fields', () => {
  for (const rate of [null, '0']) {
    const r = spawn({ rate });
    assert.ok(!r.prompt.includes(MARK));
    assert.ok(!('self_review_arm' in r.row) && !('self_review_rate' in r.row));
  }
});

for (const [label, agent, injected] of [['appended', 'ac-sonnet-medium', true], ['built-in', 'ac-sonnet-high', false]]) {
  test(`${label} protocol: the held writer gets the override and the control writer does not`, () => {
    const held = spawn({ agent, held: true });
    assert.equal(held.row.self_review_arm, 'held');
    assert.equal(held.row.self_review_rate, 0.5);
    assert.equal(held.row.self_review_injected, injected);
    assert.ok(held.prompt.includes(MARK));
    if (injected) assert.ok(held.prompt.indexOf('Self-review before you return') < held.prompt.indexOf(MARK), 'after the protocol');
    const ctl = spawn({ agent, held: false });
    assert.equal(ctl.row.self_review_arm, 'control');
    assert.ok(!ctl.prompt.includes(MARK));
  });
}

test('exclusions reach the row and append nothing', () => {
  const cases = [
    [{ prompt: 'TYPE: bounded-feature\nREVIEW: lead\nadd it' }, 'review-lead'],
    [{ prompt: 'TYPE: bounded-feature\nRISK: high\nadd it' }, 'risk-high'],
    [{ prompt: 'TYPE: bounded-feature\nCONSEQUENCE: critical\nadd it' }, 'consequence-critical'],
    [{ prompt: 'TYPE: code-review\nWRITER: sonnet/medium\nread it' }, 'non-writer'],
    [{ tiers: { default: 'gates' } }, 'tier-gates'],
  ];
  for (const [opts, why] of cases) {
    const r = spawn(opts);
    assert.equal(r.row.self_review_arm, `excluded:${why}`);
    assert.ok(!r.prompt.includes(MARK), why);
  }
});

test('the held text does not read as the parity protocol to the feature ledger', () => {
  assert.doesNotMatch(SELF_REVIEW_HELD_TEXT, /self-review protocol/);
});

test('the option ships off', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  assert.equal(m.self_review_holdout_rate.default, 0);
});
