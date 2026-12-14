import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture } from './helpers.mjs';
import {
  parseFile, computeCacheTtl, classifyPricing, breakEvenSharePct, clamp,
  costToday, costWith1h, pricingTable, computeVerdict, alreadyOneHourFrom,
  SET_GLOBALLY_DELTA_PCT, DONT_SET_DELTA_PCT, MIN_TIER_SPEND_SHARE_PCT, MIN_REQUESTS_FOR_AGENT_ROW,
  MIN_AGENT_SAVING_PCT, NO_META_AGENT_TYPE, fmtDelta, alreadyWriting1hNote,
} from '../scripts/lib/cache-ttl.mjs';

// --- fixture builders --------------------------------------------------------

function userLine(ts, { toolResult = false, isMeta = false, isCompactSummary = false, text = 'hi' } = {}) {
  const content = toolResult
    ? [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }]
    : [{ type: 'text', text }];
  const rec = { type: 'user', timestamp: ts, message: { role: 'user', content } };
  if (isMeta) rec.isMeta = true;
  if (isCompactSummary) rec.isCompactSummary = true;
  return JSON.stringify(rec);
}

function compactBoundaryLine(ts) {
  return JSON.stringify({
    type: 'system', subtype: 'compact_boundary', timestamp: ts,
    compactMetadata: { trigger: 'auto', preTokens: 100000, postTokens: 5000 },
  });
}

// usage keys: input, write5m, write1h, read, output — write total is derived
// unless writeFlatOverride is given (to exercise the flat-field fallback).
function assistantLine(ts, {
  requestId, model = 'claude-sonnet-5-20260101', input = 0, write5m = 0, write1h = 0,
  read = 0, output = 0, writeFlatOverride, blocks = [{ type: 'text', text: 'ok' }],
} = {}) {
  const usage = {
    input_tokens: input,
    cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
    cache_read_input_tokens: read,
    output_tokens: output,
  };
  if (writeFlatOverride !== undefined) usage.cache_creation_input_tokens = writeFlatOverride;
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    requestId,
    message: { id: requestId, model, usage, content: blocks },
  });
}

const T0 = Date.parse('2026-09-01T00:00:00.000Z');
const plusMs = (ms) => new Date(T0 + ms).toISOString();

function writeLines(path, lines) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}

// =============================================================================

test('dedupe of multi-line responses: one request, usage = max across lines', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'one.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      // Streamed usage: the same requestId appears twice, second line carries
      // the final (larger) token counts. Must be counted as ONE request with
      // the MAX of each field, not summed and not counted twice.
      assistantLine(plusMs(1000), { requestId: 'r1', input: 100, write5m: 50, read: 0, output: 10 }),
      assistantLine(plusMs(1500), { requestId: 'r1', input: 100, write5m: 80, read: 0, output: 40 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests.length, 1, 'two lines sharing a requestId must collapse into one request');
    assert.equal(requests[0].usage.write5m, 80, 'usage takes the MAX across the request\'s lines');
    assert.equal(requests[0].usage.write, 80);
    assert.equal(requests[0].usage.output, 40);
  } finally {
    cleanup();
  }
});

test('band classification at 4:59 / 5:01 / 60:01', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const cases = [
      { label: '4:59', gapMs: 4 * 60000 + 59000, expect: 'lt5' },
      { label: '5:01', gapMs: 5 * 60000 + 1000, expect: '5to60' },
      { label: '60:01', gapMs: 60 * 60000 + 1000, expect: 'gt60' },
    ];
    for (const c of cases) {
      const file = join(dir, `band-${c.label.replace(':', '-')}.jsonl`);
      writeLines(file, [
        userLine(plusMs(0)),
        assistantLine(plusMs(0), { requestId: 'r1', input: 10, write5m: 10 }),
        userLine(plusMs(c.gapMs), { isMeta: true }),
        assistantLine(plusMs(c.gapMs), { requestId: 'r2', input: 10, write5m: 10 }),
      ]);
      const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
      assert.equal(requests.length, 2);
      assert.equal(requests[0].band, null, 'the first request in a file has no gap');
      assert.equal(requests[1].band, c.expect, `gap of ${c.label} must classify as ${c.expect}`);
    }
  } finally {
    cleanup();
  }
});

test('band classification at the EXACT boundaries: 5:00 and 60:00 are inclusive into the 5-60min band', async () => {
  // Documented semantics (see bandFor() in lib/cache-ttl.mjs): lt5 is gap <
  // 5:00 (strictly), 5to60 is [5:00, 60:00] inclusive on BOTH ends, gt60 is
  // gap > 60:00 (strictly). Pinned here so a future refactor cannot silently
  // flip either boundary without a test noticing.
  const { dir, cleanup } = makeFixture();
  try {
    const cases = [
      { label: '5-00-exact', gapMs: 5 * 60000, expect: '5to60' },
      { label: '60-00-exact', gapMs: 60 * 60000, expect: '5to60' },
    ];
    for (const c of cases) {
      const file = join(dir, `boundary-${c.label}.jsonl`);
      writeLines(file, [
        userLine(plusMs(0)),
        assistantLine(plusMs(0), { requestId: 'r1', input: 10, write5m: 10 }),
        userLine(plusMs(c.gapMs), { isMeta: true }),
        assistantLine(plusMs(c.gapMs), { requestId: 'r2', input: 10, write5m: 10 }),
      ]);
      const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
      assert.equal(requests[1].band, c.expect, `gap of exactly ${c.label} must classify as ${c.expect}`);
    }
  } finally {
    cleanup();
  }
});

test('compaction: forces cause "compaction" and convertedTokens 0 even inside the 5-60min band', async () => {
  // Magnitudes echo a real observed compaction on this machine: a huge
  // pre-compaction read (a long-lived cache) followed by a big fresh write
  // and a much smaller read after the summary replaces the old context. The
  // NAIVE clamp formula would credit this with a large "conversion" (using
  // the old, huge prevPrefix) — which would be wrong, because the write was
  // forced by the compaction, not by a TTL that a longer setting could have
  // avoided.
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'compaction.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'r1', input: 500, write5m: 722, read: 165418 }),
      compactBoundaryLine(plusMs(10 * 60000)),
      userLine(plusMs(10 * 60000), { isCompactSummary: true }),
      assistantLine(plusMs(10 * 60000), { requestId: 'r2', input: 200, write5m: 44383, read: 16953 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, '5to60', 'the fixture gap lands in the band conversion would normally apply to');
    assert.equal(requests[1].cause.type, 'compaction');
    assert.equal(requests[1].convertedTokens, 0, 'compaction always forces a fresh write; nothing is "converted"');
  } finally {
    cleanup();
  }
});

test('compaction: also detected via the compact_boundary marker alone (isCompactSummary-flag fallback)', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'compaction-fallback.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'r1', input: 10, write5m: 100, read: 5000 }),
      compactBoundaryLine(plusMs(10 * 60000)),
      // No isCompactSummary flag on this line -- boundary adjacency alone must still flag it.
      userLine(plusMs(10 * 60000)),
      assistantLine(plusMs(10 * 60000), { requestId: 'r2', input: 10, write5m: 900, read: 100 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].cause.type, 'compaction');
    assert.equal(requests[1].convertedTokens, 0);
  } finally {
    cleanup();
  }
});

test('compaction outside the 5-60min band is still counted as a compaction cause', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'compaction-gt60.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'r1', input: 10, write5m: 100, read: 5000 }),
      compactBoundaryLine(plusMs(90 * 60000)),
      userLine(plusMs(90 * 60000), { isCompactSummary: true }),
      assistantLine(plusMs(90 * 60000), { requestId: 'r2', input: 10, write5m: 900, read: 100 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, 'gt60');
    assert.equal(requests[1].cause.type, 'compaction', 'compaction is flagged regardless of band');
    assert.equal(requests[1].convertedTokens, 0);
  } finally {
    cleanup();
  }
});

test('resume guard: previous turn ending in NON-text, next input isMeta, no tool_result -> must NOT classify as resume', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'resume-guard.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      // Previous request ends with a tool_use block, not text.
      assistantLine(plusMs(0), {
        requestId: 'r1', input: 10, write5m: 10,
        blocks: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }],
      }),
      // Connecting line IS isMeta, but carries no tool_result either.
      userLine(plusMs(12 * 60000), { isMeta: true }),
      assistantLine(plusMs(12 * 60000), { requestId: 'r2', input: 10, write5m: 10 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, '5to60');
    assert.notEqual(requests[1].cause.type, 'resume-by-lead', 'resume-by-lead REQUIRES the previous turn to have ended in text');
    assert.equal(requests[1].cause.type, 'unknown');
  } finally {
    cleanup();
  }
});

test('conversion clamp: clamps to [0, this request\'s write]', async () => {
  // clamp(prevPrefix - read, 0, write); prevPrefix = prev.input + prev.write + prev.read
  assert.equal(clamp(1400, 0, 200), 200, 'clamps DOWN to write when the raw value overshoots it');
  assert.equal(clamp(-50, 0, 200), 0, 'clamps UP to 0 when the raw value is negative');
  assert.equal(clamp(120, 0, 200), 120, 'passes through unchanged when already inside the bounds');

  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'conv.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      // prev request: input=1000, write=500, read=0 -> prevPrefix = 1500
      assistantLine(plusMs(0), { requestId: 'r1', input: 1000, write5m: 500, read: 0 }),
      userLine(plusMs(6 * 60000), { toolResult: true }),
      // this request lands in the 5-60 band; read=100, write=200
      // raw = prevPrefix(1500) - read(100) = 1400, clamped to this write (200) -> 200
      assistantLine(plusMs(6 * 60000), { requestId: 'r2', input: 10, write5m: 200, read: 100 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, '5to60');
    assert.equal(requests[1].convertedTokens, 200, 'converted tokens clamp to the CURRENT request\'s write, not the raw prefix delta');
  } finally {
    cleanup();
  }
});

test('gap cause: long tool call (tool_result carried by the connecting user line)', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'cause-tool.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), {
        requestId: 'r1', input: 10, write5m: 10,
        blocks: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }],
      }),
      userLine(plusMs(10 * 60000), { toolResult: true }),
      assistantLine(plusMs(10 * 60000), { requestId: 'r2', input: 10, write5m: 10 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, '5to60');
    assert.equal(requests[1].cause.type, 'long-tool-call');
    assert.deepEqual(requests[1].cause.toolNames, ['Bash']);
    assert.equal(requests[1].cause.waitMs, 10 * 60000);
  } finally {
    cleanup();
  }
});

test('gap cause: resume by lead (previous turn ended with text; next input isMeta)', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'cause-resume.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), {
        requestId: 'r1', input: 10, write5m: 10,
        blocks: [{ type: 'text', text: 'done for now' }],
      }),
      userLine(plusMs(20 * 60000), { isMeta: true }),
      assistantLine(plusMs(20 * 60000), { requestId: 'r2', input: 10, write5m: 10 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].band, '5to60');
    assert.equal(requests[1].cause.type, 'resume-by-lead');
  } finally {
    cleanup();
  }
});

test('gap cause: neither shape -> unknown', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'cause-unknown.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'r1', input: 10, write5m: 10, blocks: [{ type: 'text', text: 'done' }] }),
      userLine(plusMs(15 * 60000)), // plain text, not isMeta, no tool_result
      assistantLine(plusMs(15 * 60000), { requestId: 'r2', input: 10, write5m: 10 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests[1].cause.type, 'unknown');
  } finally {
    cleanup();
  }
});

test('cost math against a hand-computed expected value', () => {
  const price = { in: 2, out: 10, readMultiplier: 0.1 }; // sonnet-5 shape
  const usage = { input: 1_000_000, write: 200_000, read: 500_000, output: 100_000 };
  // Cost today = I*in + W*1.25*in + R*rm*in + O*out   (in/out per-token, $/MTok / 1e6)
  const inUsd = 2 / 1e6;
  const outUsd = 10 / 1e6;
  const expectedToday = 1_000_000 * inUsd + 200_000 * 1.25 * inUsd + 500_000 * 0.1 * inUsd + 100_000 * outUsd;
  assert.equal(costToday(usage, price), expectedToday);
  assert.ok(Math.abs(expectedToday - 3.6) < 1e-9, `sanity on the hand math itself: ${expectedToday}`);

  // Cost with 1h, conv = 50,000: (W-conv)*2*in + (R+conv)*rm*in, rest unchanged.
  const conv = 50_000;
  const expected1h = 1_000_000 * inUsd + (200_000 - conv) * 2 * inUsd + (500_000 + conv) * 0.1 * inUsd + 100_000 * outUsd;
  assert.equal(costWith1h({ ...usage, conv }, price), expected1h);
});

test('break-even formula: 0.75 / (2 - rm)', () => {
  assert.ok(Math.abs(breakEvenSharePct(0.1) - (0.75 / 1.9) * 100) < 1e-9);
  assert.ok(Math.abs(breakEvenSharePct(0.05) - (0.75 / 1.95) * 100) < 1e-9, 'Opus 5.5 read multiplier');
  assert.ok(Math.abs(breakEvenSharePct(0.025) - (0.75 / 1.975) * 100) < 1e-9, 'Fable 5.1 read multiplier');
});

test('pricing table: specific patterns win over their generic prefix (opus-5-5 vs opus-5, fable-5-1 vs fable-5)', () => {
  const cfg = pricingTable();
  assert.equal(classifyPricing('claude-opus-5-5-20260912', cfg).alias, 'opus-5-5');
  assert.equal(classifyPricing('claude-opus-5-20260601', cfg).alias, 'opus-5');
  assert.equal(classifyPricing('claude-fable-5-1-20260801', cfg).alias, 'fable-5-1');
  assert.equal(classifyPricing('claude-fable-5-20260101', cfg).alias, 'fable-5');
  assert.equal(classifyPricing('claude-fable-5-1-20260801', cfg).readMultiplier, 0.025);
  assert.equal(classifyPricing('claude-opus-5-5-20260912', cfg).readMultiplier, 0.05);
  // Fable 5.2 (claude-fable-5-2): $8 in / $40 out, cache read 0.025x; it must not fall through to the fable-5 row.
  const f52 = classifyPricing('claude-fable-5-2', cfg);
  assert.equal(f52.alias, 'fable-5-2');
  assert.equal(f52.readMultiplier, 0.025);
  assert.equal(cfg.models['fable-5-2'].in, 8);
  assert.equal(cfg.models['fable-5-2'].out, 40);
});

test('unknown model excluded from every total, and reported', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const proj = join(dir, 'projects', 'proj-a');
    const sessDir = join(proj, 'sess-1', 'subagents');
    mkdirSync(sessDir, { recursive: true });

    // A subagent transcript on an unpriced model.
    writeLines(join(sessDir, 'agent-x.jsonl'), [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'ux1', model: 'claude-unobtainium-9000', input: 100, write5m: 50, output: 10 }),
    ]);
    writeFileSync(join(sessDir, 'agent-x.meta.json'), JSON.stringify({ agentType: 'worker', model: 'claude-unobtainium-9000' }));

    // A subagent transcript on a known, priced model.
    writeLines(join(sessDir, 'agent-y.jsonl'), [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 'uy1', model: 'claude-sonnet-5-20260101', input: 100, write5m: 50, output: 10 }),
    ]);
    writeFileSync(join(sessDir, 'agent-y.meta.json'), JSON.stringify({ agentType: 'worker', model: 'claude-sonnet-5-20260101' }));

    const result = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: join(dir, 'projects') });
    assert.equal(result.totals.requests, 1, 'the unpriced model must not be counted in totals');
    assert.equal(result.unknownModels.length, 1);
    assert.equal(result.unknownModels[0].model, 'claude-unobtainium-9000');
    assert.equal(result.unknownModels[0].count, 1);
  } finally {
    cleanup();
  }
});

test('<synthetic> model lines are skipped entirely', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const file = join(dir, 'synth.jsonl');
    writeLines(file, [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), { requestId: 's1', model: '<synthetic>', input: 999, write5m: 999 }),
      assistantLine(plusMs(1000), { requestId: 's2', model: 'claude-sonnet-5-20260101', input: 10, write5m: 10 }),
    ]);
    const requests = await parseFile(file, { kind: 'subagent', agentType: 'worker' });
    assert.equal(requests.length, 1, 'a <synthetic> line must never start or contribute to a counted request');
    assert.equal(requests[0].model, 'claude-sonnet-5-20260101');
  } finally {
    cleanup();
  }
});

test('computeCacheTtl end-to-end: main split, subagent aggregation, verdict present', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    const proj = join(root, 'proj-a');

    // Main session: writes 1h cache (as a subscription-plan main conversation does).
    writeLines(join(proj, 'main-sess.jsonl'), [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), {
        requestId: 'm1', model: 'claude-sonnet-5-20260101', input: 100, write1h: 400, output: 20,
      }),
    ]);

    // One subagent transcript, two requests: first request cold-start, second
    // in the 5-60 band via a long tool call, so conv should be > 0.
    const subDir = join(proj, 'main-sess', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeLines(join(subDir, 'agent-1.jsonl'), [
      userLine(plusMs(0)),
      assistantLine(plusMs(0), {
        requestId: 'sa1', model: 'claude-sonnet-5-20260101', input: 1000, write5m: 500, read: 0,
        blocks: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }],
      }),
      userLine(plusMs(6 * 60000), { toolResult: true }),
      assistantLine(plusMs(6 * 60000), {
        requestId: 'sa2', model: 'claude-sonnet-5-20260101', input: 10, write5m: 200, read: 100, output: 5,
      }),
    ]);
    writeFileSync(join(subDir, 'agent-1.meta.json'), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet' }));

    const result = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root });

    assert.equal(result.mainRequestsScanned, 1);
    assert.equal(result.mainSession.write1hSharePct, 100, 'the only main write in the fixture is 1h');

    assert.equal(result.subagentRequestsScanned, 2);
    assert.equal(result.totals.band560Requests, 1);
    assert.ok(result.totals.convMTok > 0, 'the long-tool-call gap must convert some write to read');
    assert.equal(result.perAgentModel.length, 1);
    assert.match(result.perAgentModel[0].label, /general-purpose/);
    assert.equal(typeof result.verdict, 'string');
    assert.ok(result.verdict.length > 0);

    assert.equal(result.policy.allFiveMin, result.totals.costToday);
    assert.equal(result.policy.allOneHour, result.totals.cost1h);
  } finally {
    cleanup();
  }
});

// --- computeVerdict: pure function over hand-built rows, one test per branch

function modelRow(label, { requests = 1000, costToday: today = 100, deltaPct = 0 } = {}) {
  return {
    label, requests, band560Requests: 0, writeMTok: 1, convMTok: 0, convOverWritePct: 0,
    breakEvenPct: 39.5, costToday: today, cost1h: today * (1 + deltaPct / 100), deltaPct,
  };
}

function agentRow(label, { requests = 1000, costToday: today = 100, deltaPct = 0 } = {}) {
  return {
    label, requests, band560Requests: 0, writeMTok: 1, convMTok: 0, convOverWritePct: 0,
    breakEvenPct: 39.5, costToday: today, cost1h: today * (1 + deltaPct / 100), deltaPct,
  };
}

test('verdict: set globally when delta clears the threshold and no big tier is positive', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 900, deltaPct: -1.5 }), modelRow('opus-5', { costToday: 100, deltaPct: -3 })];
  const v = computeVerdict({
    perModel,
    perAgentModel: [],
    totals: { costToday: 1000, deltaPct: SET_GLOBALLY_DELTA_PCT - 0.5 },
    policy: { opusFableOnlyDeltaPct: -2 },
  });
  assert.match(v.text, /set subagentPromptCacheTtl to "1h" globally/);
  assert.equal(v.breakEvenByTier.length, 2, 'break-even lines are always returned alongside the verdict');
});

test('verdict: a big tier with a positive delta vetoes the global "set it" call even past the threshold', () => {
  // Global delta clears SET_GLOBALLY_DELTA_PCT, but sonnet-5 carries far more
  // than MIN_TIER_SPEND_SHARE_PCT of spend and is itself positive -> must not
  // recommend setting it globally, even though the total looks good enough.
  const perModel = [
    modelRow('sonnet-5', { costToday: 900, deltaPct: 3 }), // 90% of spend, POSITIVE
    modelRow('opus-5', { costToday: 100, deltaPct: -20 }), // 10% of spend, very negative
  ];
  const v = computeVerdict({
    perModel,
    perAgentModel: [],
    totals: { costToday: 1000, deltaPct: SET_GLOBALLY_DELTA_PCT - 1 },
    policy: { opusFableOnlyDeltaPct: -5 },
  });
  assert.doesNotMatch(v.text, /set subagentPromptCacheTtl to "1h" globally/);
});

test('verdict: don\'t set when delta is comfortably positive and opus/fable-only is also non-negative', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: 3 })];
  const v = computeVerdict({
    perModel,
    perAgentModel: [],
    totals: { costToday: 1000, deltaPct: DONT_SET_DELTA_PCT + 0.5 },
    policy: { opusFableOnlyDeltaPct: 0.2 },
  });
  assert.match(v.text, /don't set subagentPromptCacheTtl — observed delta/);
});

test('verdict: dead zone with tier disagreement -> per-agent recommendation, built-ins and no-meta excluded', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: 0.2 })];
  const perAgentModel = [
    agentRow('widget-architect → opus-5', { requests: 2000, costToday: 500, deltaPct: -8 }), // qualifies
    agentRow('widget-reviewer → sonnet-5', { requests: 600, costToday: 50, deltaPct: -1 }), // qualifies
    agentRow('general-purpose → opus-5', { requests: 5000, costToday: 800, deltaPct: -30 }), // built-in: excluded
    agentRow(`${NO_META_AGENT_TYPE} → opus-5`, { requests: 9000, costToday: 900, deltaPct: -40 }), // no meta: excluded
    agentRow('widget-debugger → sonnet-5', { requests: 100, costToday: 10, deltaPct: -50 }), // too few requests: excluded
    agentRow('widget-builder → sonnet-5', { requests: 3000, costToday: 30, deltaPct: 5 }), // positive delta: excluded
  ];
  const v = computeVerdict({
    perModel,
    perAgentModel,
    totals: { costToday: 1000, deltaPct: 0.2 }, // inside the dead zone
    policy: { opusFableOnlyDeltaPct: -1 },
  });
  assert.match(v.text, /don't set subagentPromptCacheTtl globally/);
  assert.match(v.text, /experimental: \{ cacheTtl: "1h" \}/);
  assert.match(v.text, /widget-architect/);
  assert.match(v.text, /widget-reviewer/);
  assert.doesNotMatch(v.text, /general-purpose/);
  assert.doesNotMatch(v.text, new RegExp(NO_META_AGENT_TYPE.replace(/[()]/g, '\\$&')));
  assert.doesNotMatch(v.text, /widget-debugger/, 'below the request floor must be excluded');
  assert.doesNotMatch(v.text, /widget-builder/, 'a positive delta must be excluded even in the per-agent branch');
});

// --- Verdict: a rung whose OWN definition already carries the override ----
// (a user or project definition with experimental.cacheTtl "1h"; no shipped
// ladder rung has it since 2026-10-03) must not be re-recommended forever
// just because its measured delta stays negative.

function writeUserAgent(dir, name, withOneHour) {
  const agentsDir = join(dir, '.claude', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(agentsDir, `${name}.md`),
    `---\nname: ${name}\ndescription: long-lived role\nmodel: opus\neffort: high\n${withOneHour ? 'experimental:\n  cacheTtl: "1h"\n' : ''}---\nbody\n`,
  );
}

test('alreadyOneHourFrom: true for a definition that sets cacheTtl 1h, false for one that does not and for every shipped ladder rung', () => {
  const { dir, cleanup } = makeFixture();
  try {
    process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude');
    writeUserAgent(dir, 'widget-keeper', true);
    writeUserAgent(dir, 'widget-plain', false);
    assert.equal(alreadyOneHourFrom('widget-keeper'), true);
    assert.equal(alreadyOneHourFrom('widget-plain'), false);
    for (const rung of ['ac-opus-low', 'ac-opus-medium', 'ac-opus-high', 'ac-opus-xhigh', 'ac-opus-max']) {
      assert.equal(alreadyOneHourFrom(rung), false, `${rung} is on the 5m default`);
      assert.equal(alreadyOneHourFrom(`agent-companion:${rung}`), false, `namespaced ${rung} is on the 5m default`);
    }
    assert.equal(alreadyOneHourFrom('not-a-real-agent-type-xyz'), false, 'unresolvable name never throws');
  } finally { cleanup(); }
});

test('verdict: an agentType already on cacheTtl 1h is reported as already-set, not re-recommended', () => {
  const { dir, cleanup } = makeFixture();
  try {
  process.env.CLAUDE_CONFIG_DIR = join(dir, '.claude');
  writeUserAgent(dir, 'widget-keeper', true);
  const perModel = [modelRow('opus-5-5', { costToday: 1000, deltaPct: 0.2 })];
  const perAgentModel = [
    // A definition already carrying experimental.cacheTtl: "1h" — must be
    // excluded from the "set experimental..." list and named as already-set.
    agentRow('widget-keeper → opus-5-5', { requests: 2000, costToday: 500, deltaPct: -8 }),
    // Ordinary named definition with no override yet -> still a fresh candidate.
    agentRow('widget-architect → opus-5-5', { requests: 2000, costToday: 500, deltaPct: -8 }),
  ];
  const v = computeVerdict({
    perModel, perAgentModel, totals: { costToday: 1000, deltaPct: 0.2 }, policy: { opusFableOnlyDeltaPct: -1 },
  });
  assert.match(v.text, /already on experimental\.cacheTtl: "1h"/);
  assert.match(v.text, /widget-keeper/);
  assert.match(v.text, /set experimental: \{ cacheTtl: "1h" \} on:/);
  assert.match(v.text, /widget-architect/);
  // The already-set row must not appear in the "set ... on:" clause itself.
  const setClause = v.text.split('already on experimental')[0];
  assert.doesNotMatch(setClause, /widget-keeper/);
  } finally { cleanup(); }
});

test('verdict: dead zone with no qualifying candidate falls back to an explanatory "don\'t set" message', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: 0.1 })];
  const perAgentModel = [
    agentRow('general-purpose → opus-5', { requests: 5000, costToday: 800, deltaPct: -10 }), // built-in
    agentRow('widget-debugger → sonnet-5', { requests: 100, costToday: 10, deltaPct: -5 }), // too few requests
  ];
  const v = computeVerdict({
    perModel,
    perAgentModel,
    totals: { costToday: 1000, deltaPct: 0.1 },
    policy: { opusFableOnlyDeltaPct: 0 },
  });
  assert.match(v.text, /don't set subagentPromptCacheTtl globally/);
  assert.match(v.text, new RegExp(`no named agent definition clears ${MIN_REQUESTS_FOR_AGENT_ROW} requests`));
});

test('verdict: no priced subagent requests -> nothing to recommend, empty break-even', () => {
  const v = computeVerdict({
    perModel: [], perAgentModel: [], totals: { costToday: 0, deltaPct: 0 }, policy: { opusFableOnlyDeltaPct: 0 },
  });
  assert.match(v.text, /nothing to recommend/);
  assert.deepEqual(v.breakEvenByTier, []);
});

test('MIN_TIER_SPEND_SHARE_PCT / MIN_REQUESTS_FOR_AGENT_ROW / MIN_AGENT_SAVING_PCT are the documented magnitudes', () => {
  // Guards against a silent rename/renumbering that would desync the README table.
  assert.equal(MIN_TIER_SPEND_SHARE_PCT, 5);
  assert.equal(MIN_REQUESTS_FOR_AGENT_ROW, 500);
  assert.equal(MIN_AGENT_SAVING_PCT, 1.0);
  assert.equal(SET_GLOBALLY_DELTA_PCT, -1.0);
  assert.equal(DONT_SET_DELTA_PCT, 1.0);
});

// --- Verdict: EXACT boundaries, semantics pinned as INCLUSIVE on every one -

test('verdict boundary: global delta of EXACTLY -1.0% (== SET_GLOBALLY_DELTA_PCT) qualifies for "set it"', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: -1.0 })];
  const v = computeVerdict({
    perModel, perAgentModel: [], totals: { costToday: 1000, deltaPct: SET_GLOBALLY_DELTA_PCT },
    policy: { opusFableOnlyDeltaPct: -1 },
  });
  assert.match(v.text, /set subagentPromptCacheTtl to "1h" globally/, '<= is inclusive: exactly -1.0% must qualify');
});

test('verdict boundary: global delta of EXACTLY +1.0% (== DONT_SET_DELTA_PCT) qualifies for "don\'t set"', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: 1.0 })];
  const v = computeVerdict({
    perModel, perAgentModel: [], totals: { costToday: 1000, deltaPct: DONT_SET_DELTA_PCT },
    policy: { opusFableOnlyDeltaPct: 0 },
  });
  assert.match(v.text, /don't set subagentPromptCacheTtl — observed delta/, '>= is inclusive: exactly +1.0% must qualify');
});

test('verdict boundary: a tier at EXACTLY 5% spend share (== MIN_TIER_SPEND_SHARE_PCT) and positive still vetoes "set it"', () => {
  const perModel = [
    modelRow('sonnet-5', { costToday: 50, deltaPct: 2 }), // exactly 5% of 1000, POSITIVE
    modelRow('opus-5', { costToday: 950, deltaPct: -20 }),
  ];
  const v = computeVerdict({
    perModel, perAgentModel: [], totals: { costToday: 1000, deltaPct: SET_GLOBALLY_DELTA_PCT - 1 },
    policy: { opusFableOnlyDeltaPct: -5 },
  });
  assert.doesNotMatch(v.text, /set subagentPromptCacheTtl to "1h" globally/, '>= is inclusive: exactly 5% share must still veto');
});

test('verdict boundary: a candidate at EXACTLY -1.0% (== MIN_AGENT_SAVING_PCT) qualifies; one at -0.99% does not', () => {
  const perModel = [modelRow('sonnet-5', { costToday: 1000, deltaPct: 0.2 })]; // dead zone
  const perAgentModel = [
    agentRow('widget-architect → sonnet-5', { requests: 1000, costToday: 100, deltaPct: -1.0 }), // exactly at the floor
    agentRow('widget-reviewer → sonnet-5', { requests: 1000, costToday: 100, deltaPct: -0.99 }), // just short
  ];
  const v = computeVerdict({
    perModel, perAgentModel, totals: { costToday: 1000, deltaPct: 0.2 }, policy: { opusFableOnlyDeltaPct: -0.5 },
  });
  assert.match(v.text, /widget-architect/, 'exactly -MIN_AGENT_SAVING_PCT must qualify');
  assert.doesNotMatch(v.text, /widget-reviewer/, 'a saving smaller than MIN_AGENT_SAVING_PCT must not qualify');
});

test('window filtering: requests before the cutoff are excluded, file mtime does not leak them in', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    const proj = join(root, 'proj-old');
    const subDir = join(proj, 'sess', 'subagents');
    mkdirSync(subDir, { recursive: true });
    // A request 40 days before "now" -- outside a 30-day window.
    const oldTs = new Date(T0 - 40 * 86400000).toISOString();
    writeLines(join(subDir, 'agent-old.jsonl'), [
      JSON.stringify({ type: 'user', timestamp: oldTs, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      JSON.stringify({
        type: 'assistant', timestamp: oldTs, requestId: 'old1',
        message: {
          id: 'old1', model: 'claude-sonnet-5-20260101',
          usage: { input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 0 }, cache_read_input_tokens: 0, output_tokens: 1 },
          content: [{ type: 'text', text: 'ok' }],
        },
      }),
    ]);
    writeFileSync(join(subDir, 'agent-old.meta.json'), JSON.stringify({ agentType: 'worker', model: 'sonnet' }));

    const result = await computeCacheTtl({ days: 30, now: new Date(T0), transcriptsRoot: root });
    assert.equal(result.subagentRequestsScanned, 0, 'a request older than the window must not be counted, even though the file exists');
  } finally {
    cleanup();
  }
});

// --- Sign convention: 1h cheaper vs 1h dearer, global verdict and per-tier line ----
//
// deltaPct = (cost with 1h - cost today) / cost today, so NEGATIVE = 1h is
// cheaper. Every line that prints a delta must say which way it points (a bare
// "-0.85%" beside "don't set" read as "costs more"). These tests pin the words
// to the sign for both directions, for the global verdict and a per-tier line.

test('fmtDelta: negative delta says saves with 1h, positive says COSTS more with 1h, zero says no change', () => {
  assert.equal(fmtDelta(-6.514), '-6.51% (saves with 1h)');
  assert.equal(fmtDelta(1.926), '+1.93% (COSTS more with 1h)');
  assert.equal(fmtDelta(0), '0.00% (no change)');
  assert.equal(fmtDelta(-0.001), '0.00% (no change)', 'a value that rounds to zero is not a saving');
});

test('global verdict, 1h CHEAPER inside the bar: the line says 1h saves and why it still does not set it globally', () => {
  // The 2026-10-09 case: -0.85% is a real saving, but not the -1% needed for a global change.
  const v = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 1000, deltaPct: -0.85 })],
    perAgentModel: [],
    totals: { costToday: 1000, deltaPct: -0.85 },
    policy: { opusFableOnlyDeltaPct: -1.89 },
  });
  assert.match(v.text, /^don't set subagentPromptCacheTtl globally/);
  assert.match(v.text, /delta -0\.85% \(saves with 1h\)/);
  assert.match(v.text, /1h is cheaper overall, but by less than the 1\.00% needed for a global change/);
  assert.doesNotMatch(v.text, /COSTS more|costs more overall/, 'a cheaper 1h must never be described as costing more');
});

test('global verdict, 1h DEARER inside the bar: the line says 1h costs more', () => {
  const v = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 1000, deltaPct: 0.85 })],
    perAgentModel: [],
    totals: { costToday: 1000, deltaPct: 0.85 },
    policy: { opusFableOnlyDeltaPct: 0.5 },
  });
  assert.match(v.text, /^don't set subagentPromptCacheTtl globally/);
  assert.match(v.text, /delta \+0\.85% \(COSTS more with 1h\)/);
  assert.match(v.text, /1h is not cheaper overall/);
  assert.doesNotMatch(v.text, /saves with 1h|cheaper overall, but/, 'a dearer 1h must never be described as saving');
});

test('global verdict, 1h clearly CHEAPER: "set it" names the saving; clearly DEARER: "don\'t set" names the cost', () => {
  const cheaper = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 1000, deltaPct: -2 })],
    perAgentModel: [], totals: { costToday: 1000, deltaPct: -2 }, policy: { opusFableOnlyDeltaPct: -2 },
  });
  assert.match(cheaper.text, /^set subagentPromptCacheTtl to "1h" globally — observed delta -2\.00% \(saves with 1h\)/);
  const dearer = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 1000, deltaPct: 2 })],
    perAgentModel: [], totals: { costToday: 1000, deltaPct: 2 }, policy: { opusFableOnlyDeltaPct: 1 },
  });
  assert.match(dearer.text, /^don't set subagentPromptCacheTtl — observed delta \+2\.00% \(COSTS more with 1h\)/);
});

test('global verdict, 1h cheaper overall but a big tier costs more: the veto reason names that tier and its direction', () => {
  const v = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 900, deltaPct: 3 }), modelRow('opus-5', { costToday: 100, deltaPct: -30 })],
    perAgentModel: [], totals: { costToday: 1000, deltaPct: -2 }, policy: { opusFableOnlyDeltaPct: -5 },
  });
  assert.match(v.text, /delta -2\.00% \(saves with 1h\); 1h is cheaper overall, but sonnet-5 \(>=5% of spend\) costs more with 1h/);
});

test('per-tier line (cache-ttl.mjs CLI): a tier where 1h is cheaper prints saves, a tier where it is dearer prints COSTS', () => {
  // Two models in one fresh transcript tree, timestamps relative to now (the CLI uses the real clock).
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    const base = Date.now() - 2 * 86400000;
    const at = (ms) => new Date(base + ms).toISOString();
    const sub = join(root, 'proj-sign', 'sess', 'subagents');
    mkdirSync(sub, { recursive: true });
    // CHEAPER: opus rewrites a big prefix after a 6 min tool wait (a 1h TTL would have read it).
    writeLines(join(sub, 'agent-cheap.jsonl'), [
      userLine(at(0)),
      assistantLine(at(0), { requestId: 'c1', model: 'claude-opus-5-20260101', input: 10, write5m: 100000, blocks: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }] }),
      userLine(at(6 * 60000), { toolResult: true }),
      assistantLine(at(6 * 60000), { requestId: 'c2', model: 'claude-opus-5-20260101', input: 10, write5m: 100000, read: 0, output: 5 }),
    ]);
    writeFileSync(join(sub, 'agent-cheap.meta.json'), JSON.stringify({ agentType: 'general-purpose', model: 'opus' }));
    // DEARER: haiku never waits 5-60 min, so 1h only adds the 2x write premium.
    writeLines(join(sub, 'agent-dear.jsonl'), [
      userLine(at(0)),
      assistantLine(at(0), { requestId: 'd1', model: 'claude-haiku-4-5-20260101', input: 10, write5m: 100000 }),
      userLine(at(30000)),
      assistantLine(at(30000), { requestId: 'd2', model: 'claude-haiku-4-5-20260101', input: 10, write5m: 1000, read: 100000, output: 5 }),
    ]);
    writeFileSync(join(sub, 'agent-dear.meta.json'), JSON.stringify({ agentType: 'general-purpose', model: 'haiku' }));

    const out = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'cache-ttl.mjs'), '--days', '30'], {
      env: { ...process.env, AGENT_COMPANION_TRANSCRIPTS_ROOT: root }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(out.status, 0, out.stderr);
    const perModel = out.stdout.split('-- per model --')[1].split('-- per agentType x model --')[0];
    const opusLine = perModel.split('\n').find((l) => l.includes('opus-5'));
    const haikuLine = perModel.split('\n').find((l) => l.includes('haiku'));
    assert.ok(opusLine, perModel);
    assert.ok(haikuLine, perModel);
    assert.match(opusLine, /delta=-\d+\.\d\d% \(saves with 1h\)/);
    assert.match(haikuLine, /delta=\+\d+\.\d\d% \(COSTS more with 1h\)/);
  } finally {
    cleanup();
  }
});

test('already-writing-1h note: says it cannot tell past writes from a setting in effect', () => {
  const note = alreadyWriting1hNote(40.574);
  assert.match(note, /40\.574 MTok/);
  assert.match(note, /cannot tell past writes from a setting still in effect/);
  assert.doesNotMatch(note, /may already be in effect/, 'the old wording implied a current setting');
});

test('global verdict: a delta that rounds to zero is not described as cheaper', () => {
  const v = computeVerdict({
    perModel: [modelRow('sonnet-5', { costToday: 1000, deltaPct: -0.004 })],
    perAgentModel: [], totals: { costToday: 1000, deltaPct: -0.004 }, policy: { opusFableOnlyDeltaPct: 0 },
  });
  assert.match(v.text, /delta 0\.00% \(no change\); 1h is not cheaper overall/);
  assert.doesNotMatch(v.text, /1h is cheaper overall/);
});

// --- A limit that leaves files out is said, newest files first ----------------

function writeSubagent(root, name, tsMs, mtimeMs) {
  const subDir = join(root, 'proj-a', `sess-${name}`, 'subagents');
  mkdirSync(subDir, { recursive: true });
  const path = join(subDir, `agent-${name}.jsonl`);
  writeLines(path, [
    userLine(plusMs(tsMs)),
    assistantLine(plusMs(tsMs), { requestId: `r-${name}`, model: 'claude-sonnet-5-20260101', input: 10, write5m: 100, output: 5 }),
  ]);
  writeFileSync(join(subDir, `agent-${name}.meta.json`), JSON.stringify({ agentType: 'worker', model: 'sonnet' }));
  const t = new Date(mtimeMs);
  utimesSync(path, t, t);
}

test('a file limit keeps the newest file, and the sentence and the verdict basis name what was left out', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSubagent(root, 'old', 0, T0 + 3600000);
    writeSubagent(root, 'new', 1000, T0 + 7200000);
    const result = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root, maxFiles: 1 });
    assert.equal(result.filesScanned.subagent, 1);
    assert.equal(result.scope.newestFirst, true);
    assert.equal(result.scope.leftOutFiles, 1);
    assert.match(result.scope.sentence, /the newest files; 1 older file left out/);
    assert.equal(result.subagentRequestsScanned, 1, 'the newest file is the one that was read');
    assert.match(result.verdictBasis, /^Based on files modified 2026-09-01 to 2026-09-02 of the last 30 days \(read /);
    assert.ok(result.verdict.length > 0, 'the verdict is not withheld');
    const json = JSON.parse(JSON.stringify(result));
    assert.equal(json.scope.sentence, result.scope.sentence);
    assert.equal(json.verdictBasis, result.verdictBasis);
  } finally {
    cleanup();
  }
});

test('nothing left out: no sentence, no verdict basis, both files counted', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSubagent(root, 'old', 0, T0 + 3600000);
    writeSubagent(root, 'new', 1000, T0 + 7200000);
    const result = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root });
    assert.equal(result.scope.sentence, '');
    assert.equal(result.scope.leftOut, false);
    assert.equal(result.verdictBasis, '');
    assert.equal(result.filesScanned.subagent, 2);
    assert.equal(result.subagentRequestsScanned, 2);
  } finally {
    cleanup();
  }
});

test('cache-ttl CLI, nothing left out: text has no sentence and JSON has an empty scope sentence and basis', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSubagent(root, 'old', Date.now() - T0 - 3600000, Date.now() - 3600000);
    writeSubagent(root, 'new', Date.now() - T0, Date.now());
    const run = (extra) => spawnSync(process.execPath, [
      join(import.meta.dirname, '..', 'scripts', 'cache-ttl.mjs'), '--days', '30', ...extra,
    ], { env: { ...process.env, AGENT_COMPANION_TRANSCRIPTS_ROOT: root }, encoding: 'utf8', windowsHide: true });
    const text = run([]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /files scanned:2 main, 0 subagent|files scanned:0 main, 2 subagent/);
    assert.doesNotMatch(text.stdout, /left out/);
    assert.match(text.stdout, /VERDICT: [^\n]*[^ ]\n?$/);
    const json = JSON.parse(run(['--json']).stdout);
    assert.equal(json.scope.sentence, '');
    assert.equal(json.verdictBasis, '');
  } finally {
    cleanup();
  }
});
