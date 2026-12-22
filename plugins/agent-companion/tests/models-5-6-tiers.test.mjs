// 0.36.26: Opus 5.6 and Sonnet 5.6 are the current generation, 5.5 the previous one.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, PLUGIN_ROOT } from './helpers.mjs';
import { scanModelMismatches } from '../scripts/lib/model-mismatch.mjs';
import { classifyPinned, scanTierData } from '../scripts/lib/pinned-model.mjs';
import { resolveModel } from '../scripts/lib/api-run.mjs';
import { telemetryDir, classifyReferenceModel, classifyModel } from '../hooks/lib/context.mjs';

const tiers = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'config', 'model-tiers.json'), 'utf8'));

async function runOne(model, version, alias = 'opus') {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-12-22T12:15:00.000Z');
    appendFileSync(join(telemetryDir(), 'spawns.jsonl'),
      `${JSON.stringify({ v: 2, at: '2026-12-22T12:00:00.000Z', session_id: 's1', model: alias, model_definition: null })}\n`);
    const subDir = join(dir, 'proj', 's1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-a.jsonl'), `${[
      JSON.stringify({ type: 'user', timestamp: '2026-12-22T12:00:02.000Z', version, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-22T12:00:05.000Z', message: { role: 'assistant', model } }),
    ].join('\n')}\n`);
    return await scanModelMismatches({ now, transcriptsRoot: join(dir, 'proj') });
  } finally { cleanup(); }
}

test('tier data: opus and sonnet resolve to 5.6, sonnet defaults to medium effort', () => {
  assert.equal(tiers.tiers.opus.resolvesTo.modelId, 'claude-opus-5-6');
  assert.equal(tiers.tiers.opus.resolvesTo.displayName, 'Opus 5.6');
  assert.equal(tiers.tiers.sonnet.resolvesTo.modelId, 'claude-sonnet-5-6');
  assert.equal(tiers.tiers.sonnet.resolvesTo.displayName, 'Sonnet 5.6');
  assert.equal(tiers.tiers.sonnet.resolvesTo.defaultEffort, 'medium');
  assert.equal(tiers.aliasResolution.currentGenerationFrom, '2.1.354');
});

test('a 5.6 run is not flagged as a stale generation', async () => {
  const r = await runOne('claude-opus-5-6', '2.1.354');
  assert.equal(r.matched, 1);
  assert.deepEqual(r.mismatches, []);
});

test('a 5.5 run on a build that never offered 5.6 is not flagged', async () => {
  for (const [model, version, alias] of [['claude-opus-5-5', '2.1.353', 'opus'], ['claude-opus-5-5', '2.1.280', 'opus'], ['claude-sonnet-5-5', '2.1.300', 'sonnet']]) {
    const r = await runOne(model, version, alias);
    assert.equal(r.matched, 1, model + version);
    assert.deepEqual(r.mismatches, [], model + version);
  }
});

test('a 5.5 run on 2.1.354 or later is a stale generation, with the build recorded', async () => {
  for (const version of ['2.1.354', '2.2.0']) {
    const r = await runOne('claude-opus-5-5', version);
    assert.equal(r.mismatches.length, 1, version);
    assert.equal(r.mismatches[0].kind, 'stale_generation');
    assert.equal(r.mismatches[0].supersededBy, 'Opus 5.5');
    assert.equal(r.mismatches[0].buildVersion, version);
  }
});

test('Opus 5 two generations back stays flagged on a build that offered 5.5', async () => {
  const r = await runOne('claude-opus-5', '2.1.300');
  assert.equal(r.mismatches.length, 1);
  assert.equal(r.mismatches[0].kind, 'stale_generation');
});

test('Sonnet 5.6 thinking is always on, as the docs say', () => {
  assert.match(tiers.tiers.sonnet.resolvesTo.thinking, /always on/);
  assert.deepEqual(tiers.aliasResolution.previousGeneration, ['opus-5-5', 'sonnet-5-5']);
});

test('a pinned 5.6 is current, never superseded', () => {
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-6-20261222']) {
    assert.equal(classifyReferenceModel(id), null, id);
    assert.equal(classifyPinned(id).status, 'current', id);
  }
});

test('a pinned 5.5 is superseded, with its own reference entry and the 5.6 pointer', () => {
  for (const [id, key, label] of [['claude-opus-5-5', 'opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5-20261007', 'sonnet-5-5', 'Sonnet 5.5']]) {
    assert.equal(classifyReferenceModel(id)?.key, key, id);
    const c = classifyPinned(id);
    assert.equal(c.status, 'superseded', id);
    assert.equal(c.label, label, id);
  }
  assert.match(tiers.referenceModels['opus-5-5'].note, /Opus 5\.6/);
  assert.match(tiers.referenceModels['sonnet-5-5'].note, /Sonnet 5\.6/);
});

test('older reference entries keep their own match: Opus 5 and Sonnet 5 stay, 5.5 and 5.6 do not fall into them', () => {
  assert.equal(classifyReferenceModel('claude-opus-5')?.key, 'opus-5');
  assert.equal(classifyReferenceModel('claude-sonnet-5-20260901')?.key, 'sonnet-5');
  assert.equal(classifyReferenceModel('claude-opus-5-6')?.key, undefined);
  assert.equal(classifyReferenceModel('claude-sonnet-5-6')?.key, undefined);
});

test('the shipped tier data names no superseded model, and 5.6 ids still classify to their tier', () => {
  assert.deepEqual(scanTierData(), []);
  assert.equal(classifyModel('claude-opus-5-6').alias, 'opus');
  assert.equal(classifyModel('claude-sonnet-5-6').alias, 'sonnet');
});

test('API review runs resolve the aliases to the 5.6 ids; a full id passes through', () => {
  assert.equal(resolveModel('opus').id, 'claude-opus-5-6');
  assert.equal(resolveModel('sonnet').id, 'claude-sonnet-5-6');
  assert.equal(resolveModel('haiku').id, 'claude-haiku-5-5');
  assert.equal(resolveModel('claude-opus-5-5').id, 'claude-opus-5-5');
});
