// Plan-meter sampler (hooks/plan-meter-sample.mjs, hooks/lib/plan-meter.mjs) and the weight calibrator
// (scripts/calibrate-weights.mjs). The calibrator runs on a small synthetic history whose true weights are known.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, runScript } from './helpers.mjs';
import { stateDir } from '../hooks/lib/context.mjs';
import { parseUsage } from '../hooks/lib/plan-meter.mjs';
import { weightVerdict, applyPlan, applyAccountPlan, patchOf, storeProposal, acceptProposal, readSamples, dedupeReadings, windowFigures, scanTranscripts, main, lastingChange, ordinaryHeld, MIN_WINDOW_READINGS, MIN_WINDOW_PCT, KEEP_PREVIOUS } from '../scripts/calibrate-weights.mjs';
import { _resetPlanWeightsForTests, planWeights } from '../hooks/lib/plan-allowance.mjs';
import { readLines } from '../scripts/lib/read-lines.mjs';
import { hooksConfig } from './lib/registrations.mjs';

// The real shape of a get_usage result (desktop app, 2026-11-03), trimmed of the context block's detail.
const usageResult = (over = {}) => ({
  plan: {
    status: 'ok',
    plan: 'Ultra',
    windows: [
      { label: 'Weekly · all models', percentUsed: 73, resetsAt: '2026-11-06T16:00:00.518Z', resetsIn: '2d 20h' },
      { label: 'Weekly · Fable', percentUsed: 2, resetsAt: '2026-11-06T15:59:59.518Z', resetsIn: '2d 20h' },
    ],
    extraUsage: { enabled: true, spent: '0.00', monthlyLimit: '40.00', currency: 'USD' },
    ...over,
  },
  context: { session: 'self', status: 'ok', tokensUsed: 126688, contextWindow: 250000, percentUsed: 51, categories: [{ name: 'Messages', tokens: 34977, percent: 14 }] },
});
const TOOL = 'mcp__ccd_session_mgmt__get_usage';
const samplesPath = () => join(stateDir(), 'plan-meter-samples.jsonl');
const lines = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// --- the sampler ---------------------------------------------------------------------------------------------------

test('sampler: appends one line per reading with the weekly, Fable and 5-hour percents, plan and session; injects nothing', () => {
  const fx = makeFixture();
  try {
    const payload = { hook_event_name: 'PostToolUse', tool_name: TOOL, session_id: 'sess-1', tool_input: {}, tool_response: JSON.stringify(usageResult()) };
    const r = runHook('hooks/plan-meter-sample.mjs', payload);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', 'zero tokens: nothing injected');
    const [row] = lines(samplesPath());
    assert.equal(row.source, 'get_usage');
    assert.equal(row.weekly_pct, 73);
    assert.equal(row.fable_weekly_pct, 2);
    assert.equal('five_hour_pct' in row, false, 'no 5-hour window on Ultra');
    assert.equal(row.plan, 'Ultra');
    assert.equal(row.session_id, 'sess-1');
    assert.equal(row.weekly_resets_at, '2026-11-06T16:00:00.518Z');
    assert.ok(Number.isFinite(Date.parse(row.ts)));

    // content-block shape, a 5-hour window, a second line appended
    const five = usageResult();
    five.plan.windows.push({ label: '5-hour limit', percentUsed: 42, resetsAt: '2026-11-03T20:00:00.000Z', resetsIn: '1h' });
    const r2 = runHook('hooks/plan-meter-sample.mjs', { ...payload, tool_response: [{ type: 'text', text: JSON.stringify(five) }] });
    assert.equal(r2.stdout.trim(), '');
    const rows = lines(samplesPath());
    assert.equal(rows.length, 2);
    assert.equal(rows[1].five_hour_pct, 42);
    // an object response and an MCP-style { content: [...] } response
    runHook('hooks/plan-meter-sample.mjs', { ...payload, tool_response: usageResult() });
    runHook('hooks/plan-meter-sample.mjs', { ...payload, tool_response: { content: [{ type: 'text', text: JSON.stringify(usageResult()) }] } });
    assert.equal(lines(samplesPath()).length, 4);
  } finally { fx.cleanup(); }
});

test('sampler: bad input exits 0 silently and writes nothing', () => {
  const fx = makeFixture();
  try {
    const cases = [
      undefined, // empty stdin
      { tool_name: TOOL },
      { tool_name: TOOL, tool_response: 'not json at all' },
      { tool_name: TOOL, tool_response: '{"plan": 5}' },
      { tool_name: TOOL, tool_response: JSON.stringify({ plan: { windows: [{ label: 'Weekly · Fable', percentUsed: 2 }] } }) }, // no all-models window
      { tool_name: TOOL, tool_response: JSON.stringify({ plan: { windows: [{ label: 'Weekly · all models', percentUsed: 'lots' }] } }) },
      { tool_name: 'Bash', tool_response: JSON.stringify(usageResult()) }, // some other tool
      { tool_response: JSON.stringify(usageResult()) },
    ];
    for (const c of cases) {
      const r = runHook('hooks/plan-meter-sample.mjs', c);
      assert.equal(r.status, 0, JSON.stringify(c));
      assert.equal((r.stdout || '').trim(), '');
    }
    assert.equal(existsSync(samplesPath()), false);
    // garbage on stdin that is not JSON
    const g = runHook('hooks/plan-meter-sample.mjs', undefined);
    assert.equal(g.status, 0);
    assert.equal(parseUsage(undefined), null);
    assert.equal(parseUsage(42), null);
  } finally { fx.cleanup(); }
});

test('the sampler is registered on the get_usage tool only', () => {
  const hooks = hooksConfig().hooks.PostToolUse;
  const g = hooks.find((h) => h.hooks.some((x) => x.args.some((a) => a.endsWith('plan-meter-sample.mjs'))));
  assert.ok(g, 'registered');
  assert.ok(new RegExp(g.matcher).test(TOOL));
  assert.ok(!new RegExp(g.matcher).test('Bash'));
  assert.ok(g.hooks[0].timeout <= 5);
});

// --- the calibrator ------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const TRUE_W = { opus: 1.4, haiku: 0.4, fable: 3 };
const TRUE_UPP = 30; // units per 1%
const MODELS = { sonnet: 'claude-sonnet-5', opus: 'claude-opus-5-5', haiku: 'claude-haiku-4-5', fable: 'claude-fable-5' };
const unitsOf = (r) => (r.in + 5 * r.out + 1.25 * r.cw5 + 2 * r.cw1 + 0.1 * r.cr) * 2e-6; // cache reads at the shipped factor 1

function lcg(seed) { let a = seed; return () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; }; }

// Each model has its own token shape (Sonnet reads cache, Opus writes output, Haiku writes cache, Fable is small) and each
// window its own mix, so the weights are identifiable. Returns the requests and the readings the meter would show.
const SHAPE = {
  sonnet: { out: 1e6, cw5: 3e6, cw1: 0, cr: 150e6 },
  opus: { out: 3e6, cw5: 2e6, cw1: 1e6, cr: 30e6 },
  haiku: { out: 2e6, cw5: 12e6, cw1: 0, cr: 20e6 },
  fable: { out: 1.2e6, cw5: 6e6, cw1: 6e6, cr: 36e6 }, // roughly 5% to 20% of a window's units: at least 5% in 5 or more windows, so it is fitted of a window's units: at least 5% in all 6 windows, enough use to be fitted
};
const PER_DAY = { sonnet: 3, opus: 2, haiku: 2, fable: 1 };
const MIX = [{ sonnet: 1, opus: 0.3, haiku: 0.5, fable: 1 }, { sonnet: 0.8, opus: 1.4, haiku: 1.5, fable: 0.3 }, { sonnet: 0.6, opus: 0.8, haiku: 1, fable: 1.5 }, { sonnet: 0.9, opus: 1.8, haiku: 0.4, fable: 0.6 }, { sonnet: 0.7, opus: 1.1, haiku: 1.2, fable: 1.2 }, { sonnet: 1.1, opus: 0.6, haiku: 0.8, fable: 0.8 }];
function history({ dense = false, scale = {}, windows = 6, newer = {} } = {}) { // scale: a family's use made rarer; windows: how many of the 6 weeks; newer: { family: model id } used from the fourth week on
  const rand = lcg(7);
  const resets = ['2026-09-25T16:00:00.000Z', '2026-10-02T16:00:00.000Z', '2026-10-09T16:00:00.000Z', '2026-10-16T16:00:00.000Z', '2026-10-23T16:00:00.000Z', '2026-10-30T16:00:00.000Z'].slice(0, windows);
  const reqs = [];
  const readings = [];
  let n = 0;
  resets.forEach((reset, k) => {
    const start = Date.parse(reset) - 7 * DAY;
    let cum = 0;
    for (let d = 0; d < 7; d++) {
      let slot = 0;
      for (const fam of Object.keys(SHAPE)) {
        for (let i = 0; i < PER_DAY[fam]; i++) {
          const sc = MIX[k][fam] * (0.3 + 1.4 * rand()) * (scale[fam] ?? 1);
          const sh = SHAPE[fam];
          const r = { fam, t: start + d * DAY + (1 + (slot += 1)) * 3600e3, in: 1000, out: Math.round(sh.out * sc), cw5: Math.round(sh.cw5 * sc), cw1: Math.round(sh.cw1 * sc), cr: Math.round(sh.cr * sc) };
          reqs.push({ ...r, id: `r${n += 1}`, model: k >= 3 ? newer[fam] : undefined });
          cum += unitsOf(r) * (fam === 'sonnet' ? 1 : TRUE_W[fam]);
        }
      }
      readings.push({ t: start + d * DAY + 20 * 3600e3, y: Math.round(cum / TRUE_UPP), reset });
      if (dense) readings.push({ t: start + d * DAY + 12 * 3600e3, y: Math.round(cum / TRUE_UPP), reset }); // all of the day's requests are in by hour 8
    }
  });
  return { reqs, readings };
}

function writeTranscript(dir, h) {
  const proj = join(dir, 'projects', 'proj-c');
  mkdirSync(proj, { recursive: true });
  const L = [];
  for (const r of h.reqs) {
    L.push(JSON.stringify({
      type: 'assistant', requestId: r.id, timestamp: new Date(r.t).toISOString(),
      message: { id: `m_${r.id}`, model: r.model || MODELS[r.fam], usage: { input_tokens: r.in, output_tokens: r.out, cache_read_input_tokens: r.cr, cache_creation_input_tokens: r.cw5 + r.cw1, cache_creation: { ephemeral_5m_input_tokens: r.cw5, ephemeral_1h_input_tokens: r.cw1 } } },
    }));
  }
  return { proj, push: (l) => L.push(JSON.stringify(l)), flush: () => writeFileSync(join(proj, 'sess-c.jsonl'), `${L.join('\n')}\n`) };
}

// Readings: every other one through the samples file (the sampler's lines), the rest as get_usage results in the transcript;
// one reading appears in both places seconds apart (must count once).
function setup(fx, { extraWindow = false, acct = null, dense = false, hist = {} } = {}) {
  const h = history({ dense, ...hist });
  const tr = writeTranscript(fx.dir, h);
  const samples = [];
  let i = 0;
  const result = (y, reset) => JSON.stringify(usageResult({ windows: [{ label: 'Weekly · all models', percentUsed: y, resetsAt: reset, resetsIn: '1d' }] }));
  const both = h.readings[5];
  for (const r of h.readings) {
    i += 1;
    if (i % 2 === 0 || r === both) samples.push({ ts: new Date(r.t).toISOString(), source: 'get_usage', weekly_pct: r.y, weekly_resets_at: r.reset, session_id: 's' });
    if (i % 2 === 1 || r === both) {
      const tt = r === both ? r.t - 20e3 : r.t;
      tr.push({ type: 'assistant', timestamp: new Date(tt).toISOString(), message: { content: [{ type: 'tool_use', id: `tu${i}`, name: TOOL, input: {} }] } });
      tr.push({ type: 'user', timestamp: new Date(tt + 1000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: [{ type: 'text', text: result(r.y, r.reset) }] }] } });
    }
  }
  // a statusLine-style sample of the first reading (30 s later) is read too, and counts once
  const first = h.readings[0];
  samples.push({ ts: new Date(first.t + 30e3).toISOString(), session_id: 'x', rate_limits: { seven_day: { used_percentage: first.y, resets_at: Date.parse(first.reset) / 1000 } } });
  if (extraWindow) { // a window whose meter fell from 80 to 3: an unseen reset the fit cannot explain
    const reset = '2026-11-06T16:00:00.000Z';
    const st = Date.parse(reset) - 7 * DAY;
    for (const [dt, y] of [[1, 40], [2, 80], [3, 3], [4, 20]]) samples.push({ ts: new Date(st + dt * DAY).toISOString(), source: 'get_usage', weekly_pct: y, weekly_resets_at: reset });
  }
  tr.flush();
  if (acct) for (const x of samples) x.acct = acct; // the sampler's account tag (0.31.59)
  const sf = join(fx.dir, 'samples.jsonl');
  writeFileSync(sf, `${samples.map((s) => JSON.stringify(s)).join('\n')}\n`);
  return { h, projects: join(fx.dir, 'projects'), samples: sf };
}

// The weights in force are the true ones: the fit leaves them alone, so a limit can be proposed (a run that changes a weight proposes none).
const trueWeights = () => Object.fromEntries(Object.entries(TRUE_W).map(([a, w]) => [a, { weight: w, interval: [w * 0.5, w * 1.5], status: 'measured', date: '2026-10-01' }]));
const runCal = (fx, s, extra = []) => {
  const r = runScript('scripts/calibrate-weights.mjs', ['--projects', s.projects, '--samples', s.samples, '--boot', '200', '--json', ...extra], { timeout: 60000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
};

test('calibrator: recovers the known weights and units per 1% from a synthetic history, dedupes a reading seen twice', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const out = runCal(fx, s);
    const m = out.result.models;
    assert.equal(out.result.enough, true);
    // distinct readings: the history's readings once each (one was in both files, one more in the statusLine shape)
    assert.equal(out.sources.readings, s.h.readings.length);
    assert.equal(out.result.windows.length, 6);
    for (const [a, w] of Object.entries(TRUE_W)) {
      assert.ok(Math.abs(m[a].weight - w) / w < 0.1, `${a}: ${m[a].weight} against ${w}`);
      const [lo, hi] = m[a].interval; // resampling whole weekly windows (6 here) can leave the estimate just outside its own 90% range
      assert.ok(lo < hi && lo - 0.1 * (hi - lo) <= m[a].weight && m[a].weight <= hi + 0.1 * (hi - lo), `${a} interval ${lo} to ${hi} is near the estimate ${m[a].weight}`);
      assert.ok(m[a].calls > 0 && m[a].readings > 0);
    }
    assert.equal(m.sonnet.weight, 1);
    assert.ok(Math.abs(out.result.upp.value - TRUE_UPP) / TRUE_UPP < 0.08, `units per 1%: ${out.result.upp.value}`);
    assert.ok(out.result.rms < 1, `residual ${out.result.rms}`);
  } finally { fx.cleanup(); }
});

test('calibrator: a weight fitted while the windows mix two generations is proposed, never written; accepting it is separate', () => {
  const fx = makeFixture();
  try {
    const off = { ...trueWeights(), opus: { weight: 0.8, status: 'measured', date: '2026-10-01' }, fable: { weight: 1, status: 'measured', date: '2026-10-01' } };
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(join(fx.stateDir, 'plan-weights.json'), JSON.stringify({ models: off }));
    const s = setup(fx, { hist: { newer: { opus: 'claude-opus-5-6' } } });
    const out = runCal(fx, s, ['--apply']);
    assert.deepEqual(out.result.models.opus.generations, ['5.5', '5.6']);
    assert.equal(out.apply.patch.models?.opus, undefined);
    const d = out.apply.decisions.find((x) => x.what === 'models.opus');
    assert.equal(d.kind, 'proposed');
    assert.match(d.reason, /^opus weight not applied: the window mixes 5\.5 and 5\.6 /);
    assert.equal(out.apply.patch.models, undefined, 'Fable is fitted with the mixed Opus, so it is not written either');
    assert.equal(out.written, undefined);
    const held = out.proposal.items.find((i) => i.figure === 'weight:fable');
    assert.match(held.why, /the window mixes opus \(fitted together\) 5\.5 and 5\.6$/);
    const weightsFile = join(fx.stateDir, 'plan-weights.json');
    const item = out.proposal.items.find((i) => i.figure === 'weight:opus');
    assert.ok(Math.abs(item.new - TRUE_W.opus) / TRUE_W.opus < 0.1, `proposed ${item.new}`);
    assert.match(out.proposal.acceptWeightCommand, /--accept .*weight:opus/);
    assert.equal(JSON.parse(readFileSync(weightsFile, 'utf8')).models.opus.weight, 0.8);

    const text = runScript('scripts/calibrate-weights.mjs', ['--projects', s.projects, '--samples', s.samples, '--boot', '200'], { timeout: 60000 });
    assert.match(text.stdout, /opus: would be proposed\. opus weight not applied: the window mixes 5\.5 and 5\.6/);

    const both = runScript('scripts/calibrate-weights.mjs', ['--accept', 'weight:opus,default'], { timeout: 60000 });
    assert.equal(both.status, 2, both.stdout);
    assert.match(both.stdout, /separate commands/);
    const ok = runScript('scripts/calibrate-weights.mjs', ['--accept', 'weight:opus'], { timeout: 60000 });
    assert.equal(ok.status, 0, ok.stderr || ok.stdout);
    assert.match(ok.stdout, /Accepted the opus weight/);
    assert.equal(JSON.parse(readFileSync(weightsFile, 'utf8')).models.opus.weight, item.new);
  } finally { fx.cleanup(); }
});

test('calibrator: with Opus mixed and Fable pure, no weight is written and all are proposed', () => {
  const model = (weight, generations) => ({ weight, interval: [weight - 0.05, weight + 0.05], readings: 40, calls: 500, use: { share: 0.3, windows: 6 }, generations });
  const result = { n: 40, windows: [{ used: 40 }], rangeWindows: 6, upp: null, models: {
    sonnet: { weight: 1, interval: null, readings: 40, calls: 500, generations: ['5.6'] },
    opus: model(1.3, ['5.5', '5.6']),
    fable: model(2, ['5']),
  } };
  const plan = applyPlan(result, { models: { opus: { weight: 0.8 }, fable: { weight: 1 } } }, '2026-11-03');
  assert.equal(plan.patch.models, undefined);
  assert.deepEqual(plan.proposals.map((p) => p.figure).sort(), ['weight:fable', 'weight:opus']);
  assert.ok(plan.decisions.every((d) => d.kind === 'proposed'));
});

test('calibrator: two generations of Sonnet, the baseline, hold every weight back', () => {
  const fx = makeFixture();
  try {
    const off = { ...trueWeights(), opus: { weight: 0.8, status: 'measured', date: '2026-10-01' }, fable: { weight: 1, status: 'measured', date: '2026-10-01' } };
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(join(fx.stateDir, 'plan-weights.json'), JSON.stringify({ models: off }));
    const s = setup(fx, { hist: { newer: { sonnet: 'claude-sonnet-5-6' } } });
    const out = runCal(fx, s, ['--apply']);
    assert.equal(out.apply.patch.models, undefined);
    assert.equal(out.written, undefined);
    const weights = out.proposal.items.filter((i) => i.figure.startsWith('weight:'));
    assert.ok(weights.length, 'stored as proposals');
    for (const i of weights) assert.match(i.why, /the window mixes Sonnet \(the baseline\) 5 and 5\.6$/);
  } finally { fx.cleanup(); }
});

test('calibrator: a window whose meter went down is left out and named; the printed fit lists weights, intervals, n and units per 1%', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { extraWindow: true });
    const out = runCal(fx, s);
    const bad = out.result.windows.filter((w) => w.excluded);
    assert.equal(bad.length, 1);
    assert.match(bad[0].excluded, /meter went down 80 -> 3/);
    assert.ok(Math.abs(out.result.models.opus.weight - TRUE_W.opus) / TRUE_W.opus < 0.1);
    const text = runScript('scripts/calibrate-weights.mjs', ['--projects', s.projects, '--samples', s.samples, '--boot', '100'], { timeout: 60000 });
    assert.equal(text.status, 0);
    assert.match(text.stdout, /^Plan weights fit: \d+ weekly readings in 6 windows/m);
    assert.match(text.stdout, /Left out: window ending 2026-11-06T16:00Z .*meter went down 80 -> 3/);
    assert.match(text.stdout, /^opus +1\.\d\d +\[/m);
    assert.match(text.stdout, /Units per 1% of the weekly limit \(Sonnet-priced\): \d\d\.\d \[/);
    assert.equal(existsSync(join(fx.stateDir, 'plan-weights.json')), false, 'no --apply: nothing written');
  } finally { fx.cleanup(); }
});

test('calibrator with ONE tagged account: output and written values are those of an untagged history (0.31.58), no account lines', () => {
  const fx = makeFixture();
  try {
    const file = join(fx.stateDir, 'config', 'plan-weights.json');
    const plain = setup(fx);
    const a = runCal(fx, plain, ['--apply']);
    const wroteA = readFileSync(file, 'utf8');
    const textA = runScript('scripts/calibrate-weights.mjs', ['--projects', plain.projects, '--samples', plain.samples, '--boot', '200', '--apply'], { timeout: 60000 }).stdout;
    rmSync(file);
    const tagged = setup(fx, { acct: 'acct-north-one' });
    const b = runCal(fx, tagged, ['--apply']);
    const wroteB = readFileSync(file, 'utf8'); // read before the second run: that run starts from the first run's weights and may move them again
    const textB = runScript('scripts/calibrate-weights.mjs', ['--projects', tagged.projects, '--samples', tagged.samples, '--boot', '200', '--apply'], { timeout: 60000 }).stdout;
    assert.deepEqual(b, a, 'the same JSON: no accounts, no accountApply');
    assert.equal('accounts' in b, false);
    assert.equal(wroteB, wroteA, 'the same written values');
    assert.equal(JSON.parse(wroteA).unitsPerPercentByAccount, undefined, 'no per-account entry for a single account');
    assert.equal(textB, textA, 'the same printed lines');
    assert.doesNotMatch(textB, /Account /);
  } finally { fx.cleanup(); }
});

test('calibrator --apply: writes a model weight only where the range leaves out the value in force, and keeps what it does not change', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    // haiku in force at 0.9 lies far outside its fitted range: changed; a key that is not a model survives
    const file = join(fx.stateDir, 'config', 'plan-weights.json');
    mkdirSync(join(fx.stateDir, 'config'), { recursive: true });
    writeFileSync(file, JSON.stringify({ models: { haiku: { weight: 0.9, interval: [0.89, 0.91], status: 'measured' } }, custom: { keep: true } }));
    const out = runCal(fx, s, ['--apply']);
    const dec = Object.fromEntries(out.apply.decisions.map((d) => [d.what, d]));
    assert.equal(dec['models.haiku'].apply, true);
    assert.equal(dec['models.haiku'].kind, 'changed');
    assert.match(dec['models.haiku'].reason, /leaves out the value in force/);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.models.opus, undefined, 'opus: the shipped value lies inside the fitted range (true 1.4), so nothing is written');
    assert.equal(written.custom.keep, true, 'other keys survive');
    assert.equal(written.models.haiku.status, 'measured');
    assert.ok(Math.abs(written.models.haiku.weight - TRUE_W.haiku) < Math.abs(0.9 - TRUE_W.haiku), 'the written weight is nearer the true one than the value in force was');
    assert.equal(typeof written.models.haiku.source, 'string');
  } finally { fx.cleanup(); }
});

const fitModel = (weight, interval, held) => ({ weight, interval, readings: 20, calls: 100, ...(held ? { held } : {}) });
const planResult = (models, { upp = { value: 26.8, interval: [26, 27.5], windows: 6 }, rangeWindows = 6 } = {}) => ({
  n: 30, rangeWindows, windows: Array.from({ length: 6 }, () => ({ used: true })), upp,
  models: { sonnet: fitModel(1, null), ...models },
});

test('applyPlan: a weight changes only when its range leaves out the value in force, with enough use, enough windows and a weight above zero; units per 1% is only ever proposed', () => {
  const current = {
    cacheReadFactor: { value: 1 },
    unitsPerPercent: { value: 28.6, interval: [28.4, 28.8] },
    models: { sonnet: { weight: 1 }, opus: { weight: 1.38, interval: [1.26, 1.51] }, haiku: { weight: 0.5, interval: [0.1, 0.9] }, fable: { weight: 5, interval: [2.3, 3.2] } },
  };
  const result = planResult({ opus: fitModel(1.42, [1.3, 1.6]), haiku: fitModel(0.2, [0.15, 0.25]), fable: fitModel(5, null, 'too little use (0.1% of units; at least 5% in 0 of 5 windows needed)') });
  const { patch, proposals, decisions } = applyPlan(result, current, '2026-11-03');
  assert.deepEqual(Object.keys(patch.models), ['haiku'], 'only haiku: its range leaves out 0.5; opus range holds 1.38; fable is held');
  assert.equal(patch.unitsPerPercent, undefined, 'a limit is never in the patch');
  const by = Object.fromEntries(decisions.map((d) => [d.what, d]));
  assert.match(by['models.opus'].reason, /fits the data/);
  assert.match(by['models.fable'].reason, /too little use/);
  assert.equal(by['models.fable'].kind, 'kept');
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].figure, 'default');
  assert.equal(proposals[0].new, 26.8);
  // a narrower range that still holds the value in force writes nothing
  const narrow = planResult({ opus: fitModel(1.38, [1.37, 1.39]) }, { upp: { value: 28.6, interval: [28.5, 28.7], windows: 6 } });
  const rn = applyPlan(narrow, current);
  assert.equal(rn.patch.models, undefined);
  assert.equal(rn.proposals.length, 0, 'the range holds the limit in force: nothing proposed');
  // fewer than 5 windows: no reliable range, nothing written or proposed
  const few = planResult({ opus: fitModel(2.4, null) }, { upp: { value: 20, interval: null, windows: 4, noRange: true }, rangeWindows: 4 });
  const rf = applyPlan(few, current);
  assert.equal(rf.patch.models, undefined);
  assert.equal(rf.proposals.length, 0);
  assert.match(rf.decisions.find((d) => d.what === 'models.opus').reason, /no reliable range/);
  assert.match(rf.decisions.find((d) => d.what === 'unitsPerPercent').reason, /no reliable range/);
  // a weight at or below zero is never written
  const neg = planResult({ opus: fitModel(-0.2, [-0.3, -0.1]) });
  assert.equal(applyPlan(neg, current).patch.models, undefined);
  // no weight in force: the fit is written
  assert.deepEqual(Object.keys(applyPlan(planResult({ opus: fitModel(1.4, [1.3, 1.5]) }), { ...current, models: { sonnet: { weight: 1 } } }).patch.models), ['opus']);
});

test('weightVerdict: a weight on the fit bound or a range collapsed to a point is never applied; a sound fit still is', () => {
  const m = (weight, interval) => ({ weight, interval, readings: 50 });
  const top = weightVerdict(m(8, [7.9, 8]), 1.4, 6);
  assert.equal(top.apply, false);
  assert.match(top.reason, /upper bound/);
  assert.equal(weightVerdict(m(8, [7.9, 8]), null, 6).apply, false, 'also with no value in force');
  const point = weightVerdict(m(2, [2, 2]), 1.4, 6);
  assert.equal(point.apply, false);
  assert.match(point.reason, /single point/);
  assert.equal(weightVerdict(m(2, [1.8, 2.2]), 1.4, 6).apply, true, 'a sound fit that leaves out the value in force applies');
});

test('calibrator inputs: samples file reads both line shapes; near-identical readings dedupe', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 's.jsonl');
    writeFileSync(f, [
      JSON.stringify({ ts: '2026-11-01T10:00:00Z', source: 'get_usage', weekly_pct: 10, weekly_resets_at: '2026-11-06T16:00:00Z' }),
      JSON.stringify({ ts: '2026-11-01T11:00:00Z', rate_limits: { seven_day: { used_percentage: 12, resets_at: 1793030400 } } }),
      'torn line',
      JSON.stringify({ ts: 'bad', weekly_pct: 1 }),
    ].join('\n'));
    const r = readSamples(f);
    assert.equal(r.length, 2);
    assert.equal(r[1].weekly, 12);
    assert.equal(r[1].resetMs, 1793030400000);
    const d = dedupeReadings([{ ...r[0] }, { ...r[0], t: r[0].t + 60e3 }, { ...r[0], t: r[0].t + 600e3 }]);
    assert.equal(d.length, 2, 'within 3 minutes is one reading, 10 minutes later is another');
  } finally { fx.cleanup(); }
});

// --- The lasting-change rule ---------------------------------------------------------------------------------------------
const WK = 7 * DAY;
const T0 = Date.parse('2026-11-03T00:00:00Z');
// rows of one window that open `open` days after T0 and carry the figure `upp` (y = x / upp, Sonnet only), readings n, top reading ~ n*6
const winRows = (idx, upp, { n = 10, open = idx * 7 + 1 } = {}) => {
  const win = T0 + open * DAY + WK;
  return Array.from({ length: n }, (_, k) => {
    const y = (k + 1) * 6;
    return { t: win - WK + (k + 1) * 3600e3, y, win, U: { sonnet: y * upp, opus: 0, haiku: 0, fable: 0 }, C: {} };
  });
};
const figs = (list) => windowFigures(list.flatMap((v, i) => winRows(i, v)));
const IN_FORCE = { value: 28.6, interval: [28.4, 28.8], date: '2026-11-03', status: 'measured' };

test('a window counts only with enough readings and enough of the meter', () => {
  assert.ok(MIN_WINDOW_READINGS >= 2 && MIN_WINDOW_PCT >= 10);
  const thin = windowFigures(winRows(0, 25, { n: MIN_WINDOW_READINGS - 1 }));
  assert.equal(thin[0].counts, false);
  const low = windowFigures(winRows(0, 25, { n: MIN_WINDOW_READINGS }).map((r) => ({ ...r, y: 1 + r.y / 100, U: { ...r.U, sonnet: (1 + r.y / 100) * 25 } })));
  assert.equal(low[0].counts, false, 'the meter never got high');
  const ok = windowFigures(winRows(0, 25));
  assert.equal(ok[0].counts, true);
  assert.ok(Math.abs(ok[0].value - 25) < 1e-9);
  assert.ok(!JSON.stringify(ok).includes('"rows"'), 'rows stay out of the JSON');
});

test('lasting change: three windows on one side, outside the interval -> applied, fitted over those windows only', () => {
  const r = lastingChange(figs([28.6, 28.7, 25, 24.8, 25.3]), IN_FORCE);
  assert.equal(r.apply, true);
  assert.equal(r.windows, 3, 'the run stops at the window inside the interval');
  assert.ok(Math.abs(r.value - 25.03) < 0.3, String(r.value));
  assert.ok(r.interval && r.interval[0] <= r.value && r.value <= r.interval[1]);
});

test('lasting change: two windows, or one far-off window among good ones, never apply', () => {
  assert.equal(lastingChange(figs([28.6, 28.6, 28.6, 25, 25]), IN_FORCE).apply, false, 'two');
  assert.equal(lastingChange(figs([28.6, 28.6, 10, 28.6, 28.6]), IN_FORCE).apply, false, 'one far-off');
  assert.equal(lastingChange(figs([28.6, 10, 28.6]), IN_FORCE).apply, false, 'one far-off, newest inside');
});

test('lasting change: three where one is inside the interval, or one on the other side, do not apply', () => {
  assert.equal(lastingChange(figs([25, 25, 28.6, 25, 25]), IN_FORCE).apply, false, 'one inside breaks the run');
  assert.equal(lastingChange(figs([25, 25, 25, 28.6]), IN_FORCE).apply, false, 'newest inside');
  assert.equal(lastingChange(figs([25, 25, 32, 25, 25]), IN_FORCE).apply, false, 'one on the other side breaks the run');
  assert.equal(lastingChange(figs([25, 32, 25, 25]), IN_FORCE).apply, false, 'two newest only');
  assert.equal(lastingChange(figs([32, 33, 34]), IN_FORCE).apply, true, 'three above also counts');
});

test('lasting change: only windows that opened after the date of the figure in force count; thin windows do not', () => {
  const cur = { ...IN_FORCE, date: '2026-11-20' }; // windows 0..2 open 11-04, 11-11, 11-18: older
  assert.equal(lastingChange(figs([25, 25, 25, 25, 25]), cur).apply, false, 'only 2 newer');
  assert.equal(lastingChange(figs([25, 25, 25, 25, 25, 25]), cur).apply, true);
  const thin = windowFigures([...winRows(0, 25), ...winRows(1, 25), ...winRows(2, 25, { n: MIN_WINDOW_READINGS - 1 })]);
  assert.equal(lastingChange(thin, IN_FORCE).apply, false, 'a window with too few readings does not count');
});

test('lasting change: no interval on the figure in force -> a band around it', () => {
  const cur = { value: 28.6, date: '2026-11-03', status: 'configured' };
  assert.equal(lastingChange(figs([27.5, 27.5, 27.5]), cur).apply, false, '4% below is inside the band');
  assert.equal(lastingChange(figs([26, 26, 26]), cur).apply, true, '9% below is outside');
});

const ACCT = 'account-test-one-0000';
const accountOf = (values) => {
  const rows = values.flatMap((v, i) => winRows(i, v));
  return { enough: true, n: rows.length, windows: values.length, unattributedWindows: 0, upp: { value: 25, interval: [24, 26] }, perWindow: windowFigures(rows) };
};

test('hand-set entry: a tighter interval does not replace it, three newer disagreeing windows do; the old entry is kept', () => {
  const fx = makeFixture();
  try {
    _resetPlanWeightsForTests();
    const hand = { value: 22, status: 'configured', date: '2026-11-03', source: 'by hand' };
    const current = { cacheReadFactor: { value: 1 }, unitsPerPercent: { value: 28.6, interval: [28.4, 28.8], status: 'measured', date: '2026-11-03' }, unitsPerPercentByAccount: { [ACCT]: hand } };
    // windows that agree with the hand figure: tighter-way would be possible (no interval in force), but it must not replace it
    const agree = applyAccountPlan({ [ACCT]: accountOf([22, 22, 22, 22]) }, current, '2026-12-14');
    assert.equal(agree.proposals.length, 0);
    assert.match(agree.decisions[0].reason, /by hand/);
    const two = applyAccountPlan({ [ACCT]: accountOf([22, 22, 30, 30]) }, current, '2026-12-14');
    assert.equal(two.proposals.length, 0, 'two are not enough');
    const three = applyAccountPlan({ [ACCT]: accountOf([22, 30, 30, 30]) }, current, '2026-12-14');
    const e = patchOf(three.proposals).unitsPerPercentByAccount[ACCT];
    assert.ok(Math.abs(e.value - 30) < 0.2);
    assert.equal(e.status, 'measured');
    assert.equal(e.date, '2026-12-14');
    assert.deepEqual(e.previous, [hand]);
    assert.equal(three.lasting.length, 1);
    assert.deepEqual({ ...three.lasting[0], from: undefined, to: undefined }, { what: `unitsPerPercentByAccount.${ACCT}`, account: ACCT.slice(0, 8), old: 22, new: e.value, windows: 3, from: undefined, to: undefined });
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('a second lasting change keeps both replaced entries, newest first, at most five', () => {
  const first = { value: 25, interval: [24, 26], status: 'measured', date: '2026-11-03', previous: [{ value: 28.6, interval: [28.4, 28.8], status: 'measured', date: '2026-11-03' }] };
  const current = { cacheReadFactor: { value: 1 }, unitsPerPercent: IN_FORCE, unitsPerPercentByAccount: { [ACCT]: first } };
  const r = applyAccountPlan({ [ACCT]: accountOf([32, 32, 32]) }, current, '2026-12-14');
  const prev = patchOf(r.proposals).unitsPerPercentByAccount[ACCT].previous;
  assert.equal(prev.length, 2);
  assert.equal(prev[0].value, 25);
  assert.equal(prev[1].value, 28.6);
  assert.deepEqual(Object.keys(prev[0]).sort(), ['date', 'interval', 'status', 'value']);
  const long = { ...first, previous: Array.from({ length: KEEP_PREVIOUS }, (_, i) => ({ value: 10 + i, status: 'measured' })) };
  const r2 = applyAccountPlan({ [ACCT]: accountOf([32, 32, 32]) }, { ...current, unitsPerPercentByAccount: { [ACCT]: long } }, '2026-12-14');
  assert.equal(patchOf(r2.proposals).unitsPerPercentByAccount[ACCT].previous.length, KEEP_PREVIOUS);
});

test('the global figure follows the same rule (one account, or none), and a hand-set one is not replaced by a tighter interval', () => {
  const result = (values, upp) => ({ n: 30, windows: values.map(() => ({ used: true })), models: { sonnet: { weight: 1, interval: null } }, upp, perWindow: figs(values) });
  const tight = { value: 28.6, interval: [28.5, 28.7] };
  const cur = { cacheReadFactor: { value: 1 }, unitsPerPercent: IN_FORCE };
  const r = applyPlan(result([25, 25, 25], { value: 25, interval: [24.9, 25.1] }), cur, '2026-12-14');
  assert.equal(r.lasting.length, 1);
  assert.equal(patchOf(r.proposals).unitsPerPercent.previous[0].value, 28.6);
  assert.equal(r.lasting[0].old, 28.6);
  const hand = { cacheReadFactor: { value: 1 }, unitsPerPercent: { value: 28.6, status: 'assumed', date: '2026-11-03' } };
  const h1 = applyPlan(result([28.6, 28.6, 28.6], tight), hand, '2026-12-14');
  assert.equal(h1.proposals.length, 0, 'not replaced by a tighter interval');
  assert.match(h1.decisions.find((d) => d.what === 'unitsPerPercent').reason, /by hand/);
  assert.ok(patchOf(applyPlan(result([20, 20, 20], tight), hand, '2026-12-14').proposals).unitsPerPercent, 'proposed after three newer windows');
});

test('calibrator CLI: a lasting change is named in one line, "would be proposed" without --apply, stored as a proposal (limit in force unchanged) with it', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true });
    const file = join(fx.stateDir, 'plan-weights.json');
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ models: trueWeights(), unitsPerPercent: { value: 22, interval: [21.5, 22.5], status: 'measured', date: '2026-10-01' } })); // far from the history's 30
    const dry = runCal(fx, s);
    assert.equal(dry.lasting.length, 1, JSON.stringify(dry.lasting));
    assert.equal(dry.lasting[0].applied, false);
    assert.equal(dry.lasting[0].old, 22);
    const text = runScript('scripts/calibrate-weights.mjs', ['--projects', s.projects, '--samples', s.samples, '--boot', '200'], { timeout: 60000 }).stdout;
    assert.match(text, /Units per 1% .*would be proposed: lasting change: \d+ windows \(\d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d\) on one side of the value in force/);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).unitsPerPercent.value, 22, 'a dry run writes nothing');
    assert.equal(existsSync(join(fx.stateDir, 'state', 'plan-weights-proposal.json')) || existsSync(join(fx.stateDir, 'plan-weights-proposal.json')), false, 'a dry run stores nothing');
    const wet = runCal(fx, s, ['--apply']);
    assert.equal(wet.lasting[0].proposed, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).unitsPerPercent.value, 22, '--apply leaves the limit in force alone');
    assert.equal(wet.proposal.inForce, false);
    const item = wet.proposal.items.find((i) => i.figure === 'default');
    assert.ok(Math.abs(item.new - TRUE_UPP) / TRUE_UPP < 0.1, String(item.new));
    assert.equal(item.old, 22);
    assert.match(wet.proposal.acceptCommand, /--accept default/);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('a window within 5% of the figure in force is no disagreement, even outside a narrow interval', () => {
  assert.equal(lastingChange(figs([27.5, 27.5, 27.5]), IN_FORCE).apply, false, '3.8% below, outside [28.4, 28.8]');
  assert.equal(lastingChange(figs([27, 27, 27]), IN_FORCE).apply, true, '5.6% below');
  assert.equal(lastingChange(figs([30.2, 30.2, 30.2]), IN_FORCE).apply, true, '5.6% above');
});

test('a window that opened before a known limit change, or on another plan than the newest, does not count', () => {
  const rows = [0, 1, 2, 3].flatMap((i) => winRows(i, 25));
  const change = T0 + 10 * DAY; // inside window 1 (day 8 to 15); window 0 ended before it
  const counted = (list) => list.map((w) => w.counts);
  assert.deepEqual(counted(windowFigures(rows, { changes: [change], now: T0 + 60 * DAY })), [false, false, true, true], 'opened before a change that is already past');
  assert.deepEqual(counted(windowFigures(rows, { changes: [change], now: T0 + 5 * DAY })), [true, true, true, true], 'a change still ahead says nothing');
  const plan = (list) => rows.map((r) => ({ ...r, plan: list[Math.round((r.win - WK - T0 - DAY) / WK)] }));
  assert.deepEqual(counted(windowFigures(plan(['Max', 'Max', 'Ultra', 'Ultra']))), [false, false, true, true], 'another plan than the newest window');
  const mixed = plan(['Ultra', 'Ultra', 'Ultra', 'Ultra']);
  mixed[15] = { ...mixed[15], plan: 'Max' }; // one sample of window 1 names another plan
  assert.deepEqual(counted(windowFigures(mixed)), [true, false, true, true], 'two plans inside one window');
  assert.deepEqual(counted(windowFigures(rows)), [true, true, true, true], 'no plan on any sample: nothing excluded');
});

test('a lasting change is not undone: the same data again changes nothing; three further windows let the ordinary way refine it', () => {
  const start = { cacheReadFactor: { value: 1 }, unitsPerPercent: IN_FORCE, unitsPerPercentByAccount: {} };
  const run = (values, upp, current) => applyAccountPlan({ [ACCT]: { ...accountOf(values), upp } }, current, '2026-12-14');
  const data = [28.6, 31, 32, 33]; // windows opened 11-04 to 11-25: the last three are 8-15% above 28.6
  const first = run(data, { value: 30.9, interval: [30.8, 31] }, start);
  const e = patchOf(first.proposals).unitsPerPercentByAccount[ACCT];
  assert.equal(e.value, 32);
  assert.deepEqual(e.interval, [31, 33]);
  assert.equal(e.windowsFrom, windowFigures(winRows(1, 31))[0].opened, 'the median windows begin here');
  const after = { ...start, unitsPerPercentByAccount: { [ACCT]: e } };
  const again = run(data, { value: 30.9, interval: [30.8, 31] }, after); // a much tighter interval fitted over the same windows
  assert.deepEqual(again.proposals, [], 'nothing changes');
  assert.match(again.decisions[0].reason, /lasting change.*3 further windows \(0 so far\)/);
  assert.equal(ordinaryHeld(accountOf(data).perWindow, e) !== null, true);
  // three further windows (opened after 2026-12-14: windows 6 to 8) inside the new interval
  const more = [...data, 32, 32, 32.4, 32.4, 32.4];
  assert.equal(ordinaryHeld(accountOf(more).perWindow, e), null);
  const refined = run(more, { value: 32.4, interval: [32.2, 32.6], windows: 8 }, after);
  assert.equal(refined.lasting.length, 0, 'not a lasting change');
  assert.equal(patchOf(refined.proposals).unitsPerPercentByAccount[ACCT].value, 32.4);
  assert.match(refined.decisions[0].reason, /the range \[32.2, 32.6\] over 8 windows leaves out the value in force \(32\)/);
  // the default figure is held the same way
  const defaultHeld = applyPlan({ n: 30, windows: [{ used: true }, { used: true }, { used: true }], models: { sonnet: { weight: 1, interval: null } }, upp: { value: 32, interval: [31.9, 32.1] }, perWindow: figs(data) }, { cacheReadFactor: { value: 1 }, unitsPerPercent: { ...e, status: 'measured' } }, '2026-12-14');
  assert.equal(defaultHeld.proposals.length, 0);
  assert.match(defaultHeld.decisions.find((d) => d.what === 'unitsPerPercent').reason, /3 further windows/);
});

test('one account, no tags: the default figure also skips a window of another limit (the window that opened before the change)', () => {
  const rows = [0, 1, 2, 3, 4].flatMap((i) => winRows(i, i < 2 ? 28.6 : 25));
  const f = windowFigures(rows, { changes: [T0 + 12 * DAY], now: T0 + 90 * DAY });
  assert.deepEqual(f.map((w) => w.counts), [false, false, true, true, true]);
  const r = lastingChange(f, IN_FORCE);
  assert.equal(r.apply, true);
  assert.equal(r.windows, 3);
});

test('calibrator CLI: a typed limit gets one line saying it still wins, against the NEW figure; no line without a typed limit', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true });
    const file = join(fx.stateDir, 'plan-weights.json');
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ models: trueWeights(), unitsPerPercent: { value: 22, interval: [21.5, 22.5], status: 'measured', date: '2026-10-01' } }));
    const none = runCal(fx, s);
    assert.deepEqual(none.typedLimits, []);
    assert.doesNotMatch(runScript('scripts/calibrate-weights.mjs', ['--projects', s.projects, '--samples', s.samples, '--boot', '200'], { timeout: 60000 }).stdout, /typed limit/);
    const env = { CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS: '2200' };
    const args = ['--projects', s.projects, '--samples', s.samples, '--boot', '200'];
    const j = JSON.parse(runScript('scripts/calibrate-weights.mjs', [...args, '--json'], { env, timeout: 60000 }).stdout);
    assert.equal(j.typedLimits.length, 1);
    assert.equal(j.typedLimits[0].typedLimit, 2200);
    assert.equal(j.typedLimits[0].measuredLimit, Math.round(100 * j.apply.proposals.find((i) => i.figure === 'default').new * 1e6) / 1e6, 'compared with the new figure, not the one in force (22)');
    const text = runScript('scripts/calibrate-weights.mjs', args, { env, timeout: 60000 }).stdout;
    const hits = text.split('\n').filter((l) => /still wins/.test(l));
    assert.equal(hits.length, 1);
    assert.match(hits[0], /the typed limit \(2200 units\) still wins over the new measured figure \(\d+(\.\d+)? units, \d+(\.\d)? per 1%\)\. Remove the typed limit and the measured figure counts\./);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

// --- reading every transcript in full, and naming what could not be read (0.36.21) ---------------------------------------

const reqLine = (id, t, fam, extra = {}) => JSON.stringify({ type: 'assistant', requestId: id, timestamp: new Date(t).toISOString(), message: { id: `m_${id}`, model: MODELS[fam], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 } }, ...extra } });

function capture(fn) {
  const out = [];
  const log = console.log;
  console.log = (...a) => out.push(a.join(' '));
  let status;
  try { status = fn(); } finally { console.log = log; }
  return { status, text: out.join('\n') };
}

test('scan: a file is counted in full at any read size, with a line longer than the chunk, a multi-byte character across chunks and no final newline', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const whole = scanTranscripts(s.projects);
    assert.equal(whole.reqs.length, s.h.reqs.length);
    assert.deepEqual(whole.gaps, []);
    // a hand-made file: a request whose text field is far longer than the chunk and holds multi-byte characters, then a last
    // request without a newline
    const dir = join(s.projects, 'proj-big');
    mkdirSync(dir, { recursive: true });
    const t = Date.parse('2026-10-05T12:00:00Z');
    const lines = [reqLine('b1', t, 'sonnet', { content: [{ type: 'text', text: 'é日本語😀'.repeat(400) }] }), reqLine('b2', t + 1000, 'opus')];
    writeFileSync(join(dir, 'big.jsonl'), `${lines[0]}\n${lines[1]}`); // no newline after the last request
    for (const chunkBytes of [1, 7, 64, 1 << 20]) {
      const r = scanTranscripts(s.projects, { chunkBytes });
      assert.equal(r.reqs.length, s.h.reqs.length + 2, `chunk ${chunkBytes}`);
      assert.deepEqual(r.reqs, scanTranscripts(s.projects).reqs, `chunk ${chunkBytes}: the same requests`);
      assert.deepEqual(r.readings, whole.readings);
      assert.deepEqual(r.invalidLines, []);
      assert.deepEqual(r.gaps, []);
    }
  } finally { fx.cleanup(); }
});

test('scan: lines that are not JSON are counted per file; the unfinished last line of a running session is not', () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, 'projects', 'proj-x');
    mkdirSync(dir, { recursive: true });
    const t = Date.parse('2026-10-05T12:00:00Z');
    writeFileSync(join(dir, 'a.jsonl'), `${reqLine('r1', t, 'sonnet')}\n{"output_tokens": broken\n${reqLine('r2', t + 1, 'sonnet')}\r\n{"output_tokens": broken again\n{"type":"assistant","output_tokens":1`); // last line unfinished
    writeFileSync(join(dir, 'b.jsonl'), `${reqLine('r3', t + 2, 'haiku')}\n`);
    const r = scanTranscripts(join(fx.dir, 'projects'));
    assert.equal(r.reqs.length, 3);
    assert.deepEqual(r.invalidLines, [{ file: 'a.jsonl', session: 'proj-x', count: 2 }]);
    assert.deepEqual(r.gaps, []);
  } finally { fx.cleanup(); }
});

test('scan: a file that cannot be read, listed or dated is a gap with its reason; the --days cut-off and a missing folder are not', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const bad = join(s.projects, 'proj-c', 'sess-bad.jsonl');
    const failing = function* (f, o) { if (f === bad) { yield reqLine('z', 1, 'sonnet'); const e = new Error(`EACCES: permission denied, read '${f}'`); e.code = 'EACCES'; e.syscall = 'read'; throw e; } yield* readLines(f, o); };
    writeFileSync(bad, 'x\n');
    const r = scanTranscripts(s.projects, { lineReader: failing });
    assert.deepEqual(r.gaps, [{ file: 'sess-bad.jsonl', session: 'proj-c', reason: 'could not be read to its end: EACCES (read)' }]);
    assert.ok(!JSON.stringify(r.gaps).includes(fx.dir), 'no machine path in the reason');
    // a file that cannot be opened, and one whose date cannot be read
    const ghost = join(s.projects, 'proj-c', 'ghost.jsonl');
    assert.match(scanTranscripts(s.projects, { files: [ghost] }).gaps[0].reason, /^could not be read to its end: ENOENT \(open\)$/);
    assert.match(scanTranscripts(s.projects, { files: [ghost], days: 30 }).gaps[0].reason, /^date could not be read: ENOENT/);
    // a folder that cannot be listed (a file where the folder should be); a folder that does not exist is nothing to read
    const g = scanTranscripts(join(s.projects, 'proj-c', 'sess-c.jsonl'));
    assert.equal(g.gaps.length, 1);
    assert.match(g.gaps[0].reason, /^folder could not be listed: ENOTDIR/);
    assert.deepEqual(scanTranscripts(join(fx.dir, 'nothing-here')).gaps, []);
    // old files fall outside --days: skipped, not a gap
    const old = new Date(Date.now() - 400 * DAY);
    utimesSync(join(s.projects, 'proj-c', 'sess-c.jsonl'), old, old);
    const cut = scanTranscripts(s.projects, { days: 30, files: [join(s.projects, 'proj-c', 'sess-c.jsonl')] });
    assert.equal(cut.files, 0);
    assert.deepEqual(cut.gaps, []);
  } finally { fx.cleanup(); }
});

test('calibrator CLI: a transcript it cannot read is named in the text and in --json, and --apply writes nothing and exits with an error', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true });
    const file = join(fx.stateDir, 'plan-weights.json');
    mkdirSync(fx.stateDir, { recursive: true });
    const before = JSON.stringify({ models: trueWeights(), unitsPerPercent: { value: 22, interval: [21.5, 22.5], status: 'measured', date: '2026-10-01' } });
    writeFileSync(file, before); // far from the history's 30: a clean --apply would write
    const bad = join(s.projects, 'proj-c', 'sess-bad.jsonl');
    writeFileSync(bad, 'x\n');
    const failing = function* (f, o) { if (f === bad) { const e = new Error('nope'); e.code = 'EPERM'; e.syscall = 'open'; throw e; } yield* readLines(f, o); };
    const argv = ['--projects', s.projects, '--samples', s.samples, '--boot', '100', '--days', '0'];
    const seam = { scan: { lineReader: failing } };
    const dry = capture(() => main([...argv, '--json'], seam));
    assert.equal(dry.status, 0, 'a plain run still prints, with the gap named');
    const j = JSON.parse(dry.text);
    assert.deepEqual(j.gaps, [{ file: 'sess-bad.jsonl', session: 'proj-c', reason: 'could not be read to its end: EPERM (open)' }]);
    const wetJson = capture(() => main([...argv, '--json', '--apply'], seam));
    assert.equal(wetJson.status, 2);
    const w = JSON.parse(wetJson.text);
    assert.equal(w.gaps.length, 1);
    assert.match(w.applyBlocked, /wrote nothing/);
    assert.ok(!w.written);
    const wetText = capture(() => main([...argv, '--apply'], seam));
    assert.equal(wetText.status, 2);
    assert.match(wetText.text, /Not read: sess-bad\.jsonl in proj-c: could not be read to its end: EPERM \(open\)\./);
    assert.match(wetText.text, /--apply wrote nothing and stored no proposal: 1 transcript/);
    assert.equal(readFileSync(file, 'utf8'), before, 'the figures in force are untouched');
    assert.equal(existsSync(join(fx.stateDir, 'state', 'plan-weights-proposal.json')), false, 'no proposal is stored either');
    // no gap: the same run applies
    const ok = capture(() => main([...argv, '--json', '--apply']));
    assert.equal(ok.status, 0);
    const okj = JSON.parse(ok.text);
    assert.ok(!okj.written, 'the weights in force fit the data: none is written');
    assert.equal(okj.proposal.items.length, 1, 'the limit is stored as a proposal');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).unitsPerPercent.value, 22, 'and stays out of force');
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

// --- what --apply writes, what it only proposes, and --accept (0.36.21) --------------------------------------

const proposalPath = (fx) => join(fx.stateDir, 'state', 'plan-weights-proposal.json');
const userFile = (fx) => join(fx.stateDir, 'plan-weights.json');
const writeUser = (fx, obj) => { mkdirSync(fx.stateDir, { recursive: true }); writeFileSync(userFile(fx), JSON.stringify(obj)); return readFileSync(userFile(fx), 'utf8'); };
const LIMIT_22 = { value: 22, interval: [21.5, 22.5], status: 'measured', date: '2026-10-01' }; // far from the history's 30
const calArgs = (s, extra = []) => ['--projects', s.projects, '--samples', s.samples, '--boot', '200', ...extra];
const accept = (names) => runScript('scripts/calibrate-weights.mjs', ['--accept', names, '--json'], { timeout: 30000 });
// data shaped like a real week: opus is used a lot and sits near the value in force, haiku and fable are rare
const TODAY = { scale: { haiku: 0.03, fable: 0.02 } };

test('today-shaped data: no weight changes (a rare family is held even when its value in force is far off), limits are proposed and stay out of force; a second --apply gives the same', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true, hist: TODAY });
    const before = writeUser(fx, { models: { ...trueWeights(), haiku: { weight: 0.9, interval: [0.1, 0.9], status: 'assumed', date: '2026-10-01' } }, unitsPerPercent: LIMIT_22 });
    const first = runCal(fx, s, ['--apply']);
    assert.equal(first.written, undefined, 'no weight written');
    assert.equal(readFileSync(userFile(fx), 'utf8'), before, 'the file in force is byte for byte what it was: weights and the limit');
    const d = Object.fromEntries(first.apply.decisions.map((x) => [x.what, x]));
    assert.match(d['models.haiku'].reason, /held: too little use/);
    assert.equal(d['models.haiku'].kind, 'kept');
    assert.equal(d['models.opus'].kind, 'kept');
    assert.equal(d.unitsPerPercent.kind, 'proposed');
    assert.equal(first.proposal.inForce, false);
    assert.deepEqual(first.proposal.items.map((i) => i.figure), ['default']);
    assert.equal(JSON.parse(readFileSync(proposalPath(fx), 'utf8')).items[0].old, 22);
    const second = runCal(fx, s, ['--apply']);
    assert.equal(second.written, undefined);
    assert.equal(readFileSync(userFile(fx), 'utf8'), before);
    assert.deepEqual(second.proposal.items, first.proposal.items, 'the same data proposes the same');
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('a lasting change of a weight with plenty of use is applied through the CLI; that run proposes no limit; a second --apply changes no weight and then proposes the limit, which --accept puts in force', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true });
    writeUser(fx, { models: { ...trueWeights(), haiku: { weight: 0.9, interval: [0.1, 0.9], status: 'assumed', date: '2026-10-01' } }, unitsPerPercent: LIMIT_22 });
    mkdirSync(join(fx.stateDir, 'state'), { recursive: true });
    writeFileSync(proposalPath(fx), JSON.stringify({ version: 1, date: new Date().toISOString(), weights: {}, items: [{ figure: 'default', old: 22, new: 29 }] })); // an older proposal
    const preview = runCal(fx, s);
    assert.equal(preview.written, undefined, 'a preview writes nothing');
    const pd = preview.apply.decisions.find((x) => x.what === 'unitsPerPercent');
    assert.equal(pd.kind, 'kept');
    assert.match(pd.reason, /a model weight changed in this run, so limits are worked out on the next run/);
    assert.deepEqual(preview.apply.proposals, []);
    assert.match(runScript('scripts/calibrate-weights.mjs', calArgs(s), { timeout: 60000 }).stdout, /Units per 1% .*kept: a model weight changed in this run/);
    assert.equal(existsSync(proposalPath(fx)), true, 'a preview leaves the stored proposal alone');
    const one = runCal(fx, s, ['--apply']);
    const w = JSON.parse(readFileSync(userFile(fx), 'utf8'));
    assert.ok(one.written);
    assert.ok(Math.abs(w.models.haiku.weight - TRUE_W.haiku) < 0.1, `haiku ${w.models.haiku.weight}`);
    assert.equal(w.unitsPerPercent.value, 22, 'the limit is not touched');
    assert.deepEqual(one.proposal.items, [], 'no limit proposal in a run that changed a weight');
    assert.equal(acceptProposal(['default'], { current: planWeights(), file: proposalPath(fx), target: join(fx.dir, 'nowhere.json') }).ok, false, 'the older proposal can no longer be accepted');
    const afterOne = readFileSync(userFile(fx), 'utf8');
    const two = runCal(fx, s, ['--apply']);
    assert.equal(two.written, undefined, 'the same data changes no weight again');
    assert.equal(readFileSync(userFile(fx), 'utf8'), afterOne);
    assert.equal(two.proposal.items.length, 1);
    const stored = JSON.parse(readFileSync(proposalPath(fx), 'utf8'));
    assert.equal(stored.weights.haiku, w.models.haiku.weight, 'the proposal records the weights it was fitted with');
    const r = accept('default');
    assert.equal(r.status, 0, r.stdout);
    _resetPlanWeightsForTests();
    assert.equal(planWeights().unitsPerPercent.value, two.proposal.items[0].new, 'the plugin readers see the accepted limit');
    assert.equal(planWeights().models.haiku.weight, w.models.haiku.weight, 'and the weights as before');
    assert.equal(existsSync(proposalPath(fx)), false, 'an accepted proposal is used up');
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('fewer than 5 windows: no reliable range, no weight written, nothing offered', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true, hist: { windows: 4 } });
    const before = writeUser(fx, { models: { ...trueWeights(), haiku: { weight: 0.9, interval: [0.1, 0.9], status: 'assumed', date: '2026-10-01' } }, unitsPerPercent: { value: 29.5, interval: [29, 30], status: 'measured', date: '2026-10-01' } });
    const out = runCal(fx, s, ['--apply']);
    assert.equal(out.written, undefined);
    assert.equal(readFileSync(userFile(fx), 'utf8'), before);
    assert.match(out.apply.decisions.find((x) => x.what === 'models.haiku').reason, /^held: too little use .* in 4 of 5 windows needed/, 'a weight needs 5 windows of use');
    const du = out.apply.decisions.find((x) => x.what === 'unitsPerPercent');
    assert.equal(du.kind, 'kept');
    assert.match(du.reason, /no reliable range: 4 windows \(need 5\)/);
    assert.deepEqual(out.proposal.items, [], 'nothing is offered');
    assert.equal(existsSync(proposalPath(fx)), false);
    assert.equal(out.apply.patch.models, undefined);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('--accept refuses, writing nothing, with no proposal, an unknown figure, a changed value in force, changed model weights, or an old proposal; it writes exactly the stored value', () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, 'accept');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'proposal.json');
    const target = join(dir, 'plan-weights.json');
    const A8 = 'testacct';
    const cur = (u = 22, w = 1.4) => ({ unitsPerPercent: { value: u }, unitsPerPercentByAccount: {}, models: { opus: { weight: w } } });
    const entry = { value: 26.8, interval: [25.7, 27.9], status: 'measured', date: '2026-12-01', n: 30 };
    const item = (figure, old) => ({ figure, old, new: entry.value, range: entry.interval, windows: 8, why: 'x', entry });
    const now = Date.now();
    const fresh = (items = [item('default', 22), item(`account:${A8}-test`, 22)], weights = { opus: 1.4 }) => storeProposal(items, { file, weights, now: new Date(now) });
    const refused = (names, over = {}) => {
      const r = acceptProposal(names, { current: cur(), now, file, target, ...over });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(existsSync(target), false, 'nothing written');
      return r.reason;
    };
    assert.match(refused(['default']), /no stored proposal/);
    fresh();
    assert.match(refused([]), /name the figures to accept/);
    assert.match(refused(['account:ffffffff']), /not in the stored proposal/);
    assert.match(refused(['default'], { current: cur(23) }), /value in force for default is 23 now, not 22/);
    assert.match(refused(['default'], { current: cur(22, 1.5) }), /model weights in force changed since the proposal was made \(opus\)/);
    assert.match(refused(['default'], { now: now + 15 * DAY }), /older than 14 days/);
    assert.equal(existsSync(file), true, 'a refusal keeps the proposal');
    const ok = acceptProposal(['default'], { current: cur(), now, file, target });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).unitsPerPercent, entry, 'exactly the stored entry, no refit');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).items.length, 1, 'the other figure stays proposed');
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('the weekly command (--days 60 --apply) exits 0 and prints units per 1% and each weight with its range and n', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, { dense: true, hist: TODAY });
    writeUser(fx, { models: trueWeights(), unitsPerPercent: LIMIT_22 });
    const r = runScript('scripts/calibrate-weights.mjs', calArgs(s, ['--days', '60', '--apply']), { timeout: 60000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /Units per 1% of the weekly limit \(Sonnet-priced\): [\d.]+ \[[\d.]+, [\d.]+\] from \d+ windows/);
    for (const a of ['opus', 'haiku', 'fable']) assert.match(r.stdout, new RegExp(`^${a}\\s+[\\d.]+\\s+(\\[[\\d.]+, [\\d.]+\\]|-)\\s+\\d+\\s`, 'm'), `${a} row with weight, range and n`);
    assert.match(r.stdout, /Proposed, not in force\. Stored in .*--accept default/);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});
