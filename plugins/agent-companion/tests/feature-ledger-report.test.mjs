// Feature ledger report (0.34.0, ADR 0010): the context-handoff benefit, the HTML report, the weekly freshness run. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './helpers.mjs';
import { buildLedger, TEXT_FEATURE, SUFFIX_MARKS, featureOfText, attribute, splitSuffix, LEDGER_VERSION, SCAN_VERSION } from '../scripts/lib/feature-ledger-lib.mjs';
import { REGISTRY, isRetiredFeature } from '../scripts/lib/feature-registry.mjs';
import { renderHtml } from '../scripts/lib/feature-ledger-html.mjs';
import { launchLedger, ledgerDue, candidateSignal } from '../scripts/lib/ledger-weekly.mjs';
import { parseArgs } from '../scripts/feature-ledger.mjs';

const T0 = Date.parse('2026-11-23T00:00:00Z');
const T1 = Date.parse('2026-12-07T00:00:00Z');
const mkScan = (sessions) => ({
  sessions: new Map(sessions.map(([sid, proj, m, s]) => [sid, { proj, mainUnits: m, subUnits: s }])),
  injections: [{ feature: 'brevity', sid: 's1', proj: 'projA', units: 1 }, { feature: '(unattributed)', sid: 's1', proj: 'projA', units: 2 }],
  totalUnits: sessions.reduce((a, x) => a + x[2] + x[3], 0), files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [],
});
const ctxRow = (sid, kind) => ({ _t: T0 + 1000, at: '2026-11-24T00:00:00Z', session_id: sid, agent_id: `a-${sid}`, kind, phase: 'mid-run', tokens: 110000, threshold: 110000 });

test('context handoffs are counted as activity per notice and per session; compactions do not', () => {
  const scan = mkScan([['s1', 'projA', 50, 50], ['s2', 'projA', 50, 50]]);
  const telemetry = { denials: [], bashTail: [], readDedupe: [], holdout: [],
    subagentContext: [ctxRow('s1', 'size'), ctxRow('s1', 'size'), ctxRow('s2', 'size'), ctxRow('s2', 'compaction')] };
  const l = buildLedger({ scan, telemetry, since: T0, until: T1 });
  const f = l.features.find((x) => x.id === 'subagent_handoff_limits');
  assert.equal(f.benefit.count, 3);
  assert.equal(f.benefit.handoff_sessions, 2);
  assert.equal(f.benefit.activity, true);
  assert.equal(f.status, 'unproven', 'own notices are activity, never a benefit, for a token feature');
  const none = buildLedger({ scan, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: [] }, since: T0, until: T1 });
  assert.equal(none.features.find((x) => x.id === 'subagent_handoff_limits').benefit.count, 0);
});

test('the registry marks the handoff benefit', () => {
  assert.equal(REGISTRY.find((e) => e.id === 'subagent_handoff_limits').benefit.context_handoffs, true);
});

test('renderHtml: self-contained, escaped, with every section', () => {
  const scan = mkScan([['s1', 'projA<b>', 50, 50]]);
  const telemetry = { denials: [], bashTail: [], readDedupe: [], holdout: [], subagentContext: [ctxRow('s1', 'size')] };
  const html = renderHtml(buildLedger({ scan, telemetry, since: T0, until: T1 }));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.doesNotMatch(html, /<script|src=|href=|@import/i);
  for (const h of ['Per feature', 'Per project', 'Unattributed', 'Words used', 'total feature cost', 'deprecation candidate']) assert.ok(html.includes(h), h);
  assert.ok(html.includes('projA&lt;b&gt;') && !html.includes('projA<b>'), 'project names are escaped');
  assert.ok(html.includes('subagent_handoff_limits') && html.includes('context handoffs'));
  assert.doesNotMatch(html, /Held-out sessions/, 'no holdout section without holdout rows');
});

// ---- 0.35.0 report fields -----------------------------------------------------------------------------------------
const sav = (s, lo, hi) => ({ share_pct: s, lo_pct: lo, hi_pct: hi });
const fixtureLedger = () => {
  const feat = (id, extra = {}) => ({ id, class: 'token', cost: { share_pct: 0.5 }, saving: null, benefit: null, net: null, status: 'unproven', status_reason: 'reason', deprecation: { candidate: false, reason: 'ok' }, ...extra });
  const pair = { feature: 'git_brief', pair: 'git_brief=off', needed: 30, treated_n: 31, control_n: 90, mature: true, status: 'proven', reason: 'held-out reason',
    net: { share_pct: 0.4, lo_pct: 0.1, hi_pct: 0.7, driver: 'outcome' }, guardrail: { metric: 'operator corrections per session', treated: 0.2, control: 0.3 },
    outcome: { counter: 'git_state_calls', kind: 'count', unit_each: 0.077, unit_source: 'registry', treated_n: 31, control_n: 90, treated_mean: 5, control_mean: 2, diff: 0.2, lo: 0.1, hi: 0.3,
      saving: sav(0.9, 0.5, 1.3), cost_pct: 0.5, net: sav(0.4, 0.1, 0.7) } };
  return {
    v: LEDGER_VERSION, generated_at: '2026-12-07T00:00:00Z', window: { since: '2026-11-09T00:00:00Z', until: '2026-12-07T00:00:00Z', days: 28, kind: 'default' },
    totals: { feature_cost_pct: 2.5, unattributed_pct: 0.1, unattributed_injections: 3, sessions: 10 },
    apiBudget: { reviews: 4, usd: 3.5 }, projectTierGuardrail: { high_risk_unreviewed: 0 },
    features: [
      feat('git_brief', { holdout: { ...pair, pairs: [pair] }, net: { share_pct: 0.4, lo_pct: 0.1, hi_pct: 0.7, method: 'holdout' } }),
      feat('resume_guard', { proposed: 'deprecate', status: 'no-metric' }),
      feat('runaway', { proposed: 'merge:plan_allowance', status: 'no-metric' }),
      feat('routine_pins', { class: 'safety', benefit: { metric: 'unpinned routine creates denied', count: 7, lower: 4, source_rows: 7, source: 'telemetry/denials.jsonl', filter: 'routine_pin_denied' } }),
      feat('plan_allowance', { allowance: { counter: 'allowance_overrun', workers: 12, overruns: 3, overrun_rate: 0.25, notice_80: 6, notice_100: 3 } }),
    ],
    projects: [{ project: 'projA', usage_share_pct: 100, feature_cost_pct_of_project: 2.5, features: {} }],
  };
};

test('renderHtml shows the 0.35.0 blocks: proposed mark, benefit source, outcome holdout, allowance, API dollars and the guardrail', () => {
  const html = renderHtml(fixtureLedger());
  assert.ok(html.includes('proposed: deprecate') && html.includes('proposed: merge into plan_allowance'), 'proposed marks');
  assert.ok(html.includes('Proposed changes'));
  assert.ok(html.includes('7 unpinned routine creates denied') && html.includes('telemetry/denials.jsonl') && html.includes('routine_pin_denied') && html.includes('at least 4'), 'benefit count with its source');
  for (const w of ['Held-out outcome counters', 'git_state_calls', 'count per session', '+3.00', '0.90%', '0.50% to 1.30%', '0.40%', '0.10% to 0.70%', 'the counter']) assert.ok(html.includes(w), w);
  for (const w of ['Plan allowance', '25.00%', '>12<', '>3<']) assert.ok(html.includes(w), w);
  assert.ok(html.includes('$3.50') && html.includes('API review dollars') && html.includes('high-risk landings without a review (must be 0)'));
  assert.match(html, /<b class="proven">0<\/b>high-risk landings/);
  const bad = fixtureLedger(); bad.projectTierGuardrail.high_risk_unreviewed = 2;
  assert.match(renderHtml(bad), /<b class="negative">2<\/b>high-risk landings/, 'a non-zero guardrail is flagged');
  assert.doesNotMatch(html, /<script|src=|href=/i);
});

test('renderHtml escapes every new field', () => {
  const l = fixtureLedger(); const evil = '<img src=x onerror=alert(1)>"&\'';
  l.features.find((f) => f.id === 'resume_guard').proposed = `merge:${evil}`;
  const rp = l.features.find((f) => f.id === 'routine_pins').benefit; rp.source = evil; rp.filter = evil;
  const h = l.features[0].holdout.pairs[0]; h.outcome.counter = evil; h.outcome.unit_source = evil; h.pair = evil;
  l.features.find((f) => f.id === 'plan_allowance').allowance.workers = evil;
  l.apiBudget = { reviews: evil, usd: 1 }; l.projectTierGuardrail = { high_risk_unreviewed: evil };
  const html = renderHtml(l);
  assert.ok(!html.includes('<img'), 'no raw tag survives');
  assert.ok(!html.includes('onerror=alert(1)>'), 'no raw attribute payload survives');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;&quot;&amp;&#39;'));
});

test('renderHtml without the 0.35.0 fields still renders (an older ledger)', () => {
  const l = fixtureLedger(); delete l.apiBudget; delete l.projectTierGuardrail;
  l.features = l.features.filter((f) => !f.allowance && !f.proposed && !f.holdout);
  const html = renderHtml(l);
  for (const h of ['Plan allowance', 'Proposed changes', 'Held-out outcome counters', 'Beside the features']) assert.ok(!html.includes(h), h);
});

test('buildLedger: apiBudget and projectTierGuardrail are top-level, proposed and benefit source are on the entries', () => {
  const scan = mkScan([['s1', 'projA', 50, 50]]);
  const telemetry = { denials: [{ guard: 'routine-pin', outcome: 'deny', session_id: 's1', _t: T0 + 1000 }], bashTail: [], readDedupe: [], holdout: [],
    apiReviews: [{ route: 'api', ok: true, usd: 1.25 }, { route: 'api', ok: true, usd: 0.5 }, { route: 'plan', ok: true, usd: 9 }, { route: 'api', ok: false, usd: 7 }],
    spawns: [{ declared_role: 'writer', declared_risk: 'high', tool_use_id: 'tu1', session_id: 's1' }, { declared_role: 'writer', declared_risk: 'high', tool_use_id: 'tu2', session_id: 's1' }, { declared_role: 'writer', declared_risk: 'low', tool_use_id: 'tu3', session_id: 's1' }],
    reviewVerdicts: [{ caller_tool_use_id: 'tu1', session_id: 's1' }] };
  const l = buildLedger({ scan, telemetry, since: T0, until: T1 });
  assert.equal(l.v, LEDGER_VERSION);
  assert.deepEqual(l.apiBudget, { reviews: 2, usd: 1.75 });
  assert.deepEqual(l.projectTierGuardrail, { high_risk_unreviewed: 1 });
  assert.equal(l.features.find((f) => f.id === 'resume_guard').proposed, 'deprecate');
  assert.equal(l.features.find((f) => f.id === 'git_brief').proposed, undefined);
  const rp = l.features.find((f) => f.id === 'routine_pins').benefit;
  assert.equal(rp.count, 1); assert.equal(rp.source, 'telemetry/denials.jsonl'); assert.equal(rp.filter, 'routine_pin_denied'); assert.equal(rp.source_rows, 1);
  const empty = buildLedger({ scan, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: [] }, since: T0, until: T1 });
  assert.deepEqual(empty.apiBudget, { reviews: 0, usd: 0 }); assert.deepEqual(empty.projectTierGuardrail, { high_risk_unreviewed: 0 });
});

test('cost markers: every inject feature without a hook of its own has a text marker, and a hook-less marker wins over the hook owner', () => {
  const marked = new Set([...TEXT_FEATURE.map(([, f]) => f), ...SUFFIX_MARKS.map(([f]) => f)]);
  const inject = REGISTRY.filter((e) => /inject/.test(e.cost));
  for (const e of inject) if (!e.hooks.length) assert.ok(marked.has(e.id), `${e.id} injects text through another feature's hook and needs a marker`);
  for (const [, f] of [...TEXT_FEATURE, ...SUFFIX_MARKS.map(([f, re]) => [re, f])]) assert.ok(REGISTRY.some((e) => e.id === f) || isRetiredFeature(f), `marker names a registry or retired feature: ${f}`);
  const sample = {
    subagent_handoff_limits: '[agent-companion] subagent context: ac-sonnet-high (a1) passed 110K tokens of context; it was told mid-run to hand off.',
    step_budget: '[agent-companion] 20 of 25 steps used: finish, write your detail file, report what is left.',
    redo_alert: 'third attempt at this task: re-brief it or move it up a rung instead of retrying',
    knowledge_check: '[agent-companion: knowledge check] Before your first edit, run ONE WebSearch',
    worker_wait: '[agent-companion] One-wait rule for workers: one blocking call or one background command',
    writer_split: 'agent-companion (writer split): this writer brief looks too big for one worker: 6 deliverables (limit 4).',
    resource_gate: 'Shared resources: box 3/8; queue: 1) a 2m.',
    notice_hold: 'Notices held earlier, no action was needed at the time (batch b1, 2 held prompts):',
    namegate: "You are worker `w1` (name auto-assigned by agent-companion's namegate guard, since this spawn ran in the background with no name).",
  };
  for (const [f, text] of Object.entries(sample)) {
    assert.equal(featureOfText(text), f, `${f} text is marked`);
    assert.equal(attribute('runaway-notice.mjs', text), f, `${f} text delivered by a hook of another feature is charged to ${f}`);
  }
  assert.equal(attribute('runaway-notice.mjs', '[agent-companion] runaway spawn: ac-haiku was at 30 calls when it stopped'), 'runaway', 'the runaway spawn note stays with runaway');
  assert.equal(attribute('runaway-notice.mjs', '[agent-companion] subagent ac-sonnet-high (a1) handed off: "DONE: partial, handoff at x.md". Spawn a fresh worker'), 'subagent_handoff_limits');
  assert.equal(attribute('read-cap.mjs', 'plain text no marker'), 'read_cap', 'the hook owner still decides without a marker');
});

test('spawn-prompt clauses are costed to their own features', () => {
  const brief = '\n\n[agent-companion: reporting contract] short.\n[agent-companion: scope] Build the smallest change.\n[agent-companion: writer] Finish the task.\n[agent-companion: worktree] already in it.\n'
    + '[agent-companion: commands] test a file.\n[agent-companion: knowledge check] one search.\n[agent-companion: tier] project tier.\n[agent-companion: standing rules]\n- one wait.\n';
  assert.deepEqual(splitSuffix(brief).map(([f]) => f), ['brevity', 'scope_tripwire', 'subagent_handoff_limits', 'main_checkout_guard', 'resource_gate', 'knowledge_check', 'project_tier', 'standing_rules']);
  const parts = splitSuffix(`${brief}\n\nYou are worker \`w1\` (name auto-assigned by agent-companion's namegate guard, since x). Your lead is main.`);
  assert.equal(parts.at(-1)[0], 'namegate');
  assert.ok(parts.at(-2)[1].endsWith('one wait.\n') || parts.at(-2)[1].trimEnd().endsWith('one wait.'), 'the namegate text is not charged to the clause before it');
  assert.ok(SCAN_VERSION >= 3 && LEDGER_VERSION >= 2);
});

test('--out-dir is parsed and needs a value', () => {
  assert.equal(parseArgs(['--out-dir', 'x']).outDir, 'x');
  assert.throws(() => parseArgs(['--out-dir']), /needs a directory/);
});

test('--html: bare flag takes the default, a path is taken as given', () => {
  assert.equal(parseArgs(['--html']).html, true);
  assert.equal(parseArgs(['--html', 'x.html', '--json']).html, 'x.html');
  assert.equal(parseArgs(['--html', '--json']).json, true);
});

test('weekly run: due without a ledger or when the newest is older than 7 days; one attempt per 6 hours; candidates reported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-ledger-weekly-'));
  const keep = [process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH, process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH];
  delete process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH; delete process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH;
  try {
    const now = Date.parse('2026-12-07T12:00:00Z');
    assert.equal(ledgerDue(now, dir), true, 'no ledger yet');
    const file = join(dir, 'ledger-2026-11-30.json');
    writeFileSync(file, JSON.stringify({ window: { until: '2026-11-30T23:59:59Z' }, features: [{ id: 'resume_guard', deprecation: { candidate: true, reason: 'negative in 2 consecutive periods' } }, { id: 'ok', deprecation: { candidate: false } },
      // a ledger written before 0.36.18 still lists the removed features; they are no candidates
      { id: 'mcp_failure', deprecation: { candidate: true, reason: 'no metric' } }, { id: 'compact_floor', deprecation: { candidate: true, reason: 'no metric' } }] }));
    const age = (days) => { const t = new Date(now - days * 864e5); utimesSync(file, t, t); };
    age(6); assert.equal(ledgerDue(now, dir), false, 'fresh');
    age(8); assert.equal(ledgerDue(now, dir), true, 'stale');
    const calls = [];
    const spawnFn = (cmd, args, o) => { calls.push({ args, o }); return { unref() {} }; };
    assert.equal(launchLedger({ nowT: now, spawnFn, dir }).launched, true);
    assert.equal(calls[0].o.windowsHide, true); assert.equal(calls[0].o.detached, true);
    assert.ok(calls[0].args.some((a) => /resource-queue\.mjs$/.test(a)) && calls[0].args.includes('--html'), 'runs through the resource queue');
    assert.ok(calls[0].args.includes('--max-wait') && calls[0].args[calls[0].args.indexOf('--max-wait') + 1] === '3600');
    assert.equal(launchLedger({ nowT: now + 3600e3, spawnFn, dir }).launched, false, 'retry wait');
    rmSync(join(dir, 'weekly-attempt.json'), { force: true });
    assert.deepEqual(launchLedger({ nowT: now, spawnFn, dir, enabled: false }), { launched: false, reason: 'option-off' }, 'feature_ledger=false stops the weekly launch');
    assert.equal(calls.length, 1);
    assert.equal(calls.length, 1);
    const sig = candidateSignal(dir);
    assert.match(sig, /1 feature\(s\) are deprecation candidates.*resume_guard/);
    assert.doesNotMatch(sig, /mcp_failure|compact_floor/, 'a removed feature is no deprecation candidate');
    assert.ok(readFileSync(file, 'utf8').length > 0);
    process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH = '1';
    assert.equal(launchLedger({ nowT: now + 9e8, spawnFn, dir }).reason, 'disabled-by-env');
  } finally {
    if (keep[0] !== undefined) process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH = keep[0]; else delete process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH;
    if (keep[1] !== undefined) process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH = keep[1]; else delete process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('candidateSignal: a newest ledger that left files out lists no candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-cand-'));
  try {
    const feats = [{ id: 'resume_guard', deprecation: { candidate: true, reason: 'costs more than it saves' } }];
    writeFileSync(join(dir, 'ledger-a.json'), JSON.stringify({ window: { until: '2026-12-01' }, features: feats, totals: {} }));
    assert.match(candidateSignal(dir) || '', /resume_guard/);
    writeFileSync(join(dir, 'ledger-b.json'), JSON.stringify({ window: { until: '2026-12-08' }, features: feats, totals: { incomplete: true, unread_files: 2 } }));
    utimesSync(join(dir, 'ledger-b.json'), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    assert.equal(candidateSignal(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
