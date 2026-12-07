// Feature ledger report (0.34.0, ADR 0010): the context-handoff benefit, the HTML report, the weekly freshness run. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './helpers.mjs';
import { buildLedger } from '../scripts/lib/feature-ledger-lib.mjs';
import { REGISTRY } from '../scripts/lib/feature-registry.mjs';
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
    writeFileSync(file, JSON.stringify({ window: { until: '2026-11-30T23:59:59Z' }, features: [{ id: 'sample_feature', deprecation: { candidate: true, reason: 'negative in 2 consecutive periods' } }, { id: 'ok', deprecation: { candidate: false } }] }));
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
    assert.match(sig, /1 feature\(s\) are deprecation candidates.*sample_feature/);
    assert.ok(readFileSync(file, 'utf8').length > 0);
    process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH = '1';
    assert.equal(launchLedger({ nowT: now + 9e8, spawnFn, dir }).reason, 'disabled-by-env');
  } finally {
    if (keep[0] !== undefined) process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH = keep[0]; else delete process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH;
    if (keep[1] !== undefined) process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH = keep[1]; else delete process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH;
    rmSync(dir, { recursive: true, force: true });
  }
});
