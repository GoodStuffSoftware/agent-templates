// Callers of the shared line reader say what they could not read: usage event sources, usage telemetry rows, the usage runner's
// incomplete mark, and the daily checkup's spawn index. A folder named like a log stands for a file that cannot be read; a missing
// file counts as nothing. (The scout's fire log is tested in detect-standing-rules-dropped.test.mjs.)
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { loadEventSources } from '../scripts/lib/usage/events.mjs';
import { readRows } from '../scripts/lib/usage/telemetry.mjs';
import { runAnalysis, readResult } from '../scripts/lib/usage/runner.mjs';
import { incompleteOf, incompleteText } from '../scripts/lib/usage/incomplete.mjs';
import { spawnRowIndex } from '../scripts/lib/daily-checkup.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';

test('usage events: an unreadable spawn log is named, a missing one is nothing', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'root');
    mkdirSync(join(root, 'telemetry', 'spawns.jsonl'), { recursive: true }); // a folder where the log should be
    const unread = [];
    assert.deepEqual(loadEventSources(root, { unread }).spawnRows(), []);
    assert.equal(unread.length, 1);
    assert.match(unread[0].file, /spawns\.jsonl$/);
    const none = [];
    assert.deepEqual(loadEventSources(join(fx.dir, 'nowhere'), { unread: none }).spawnRows(), []);
    assert.equal(none.length, 0);
  } finally { fx.cleanup(); }
});

test('usage telemetry: an unreadable file is counted, a missing one is null and not counted', () => {
  const fx = makeFixture();
  try {
    const bad = join(fx.dir, 'spawns.jsonl');
    mkdirSync(bad);
    const unread = [];
    assert.deepEqual(readRows(bad, unread), []);
    assert.equal(unread.length, 1);
    assert.equal(readRows(join(fx.dir, 'absent.jsonl'), unread), null);
    assert.equal(unread.length, 1);
  } finally { fx.cleanup(); }
});

test('usage runner: a day built while an input log was unreadable carries an incomplete mark naming it', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'root');
    const factsDir = join(root, 'state', 'usage-facts');
    mkdirSync(factsDir, { recursive: true });
    writeFileSync(join(root, 'state', 'usage-config-digests.jsonl'), ''); // a journal that opens fine for the append but fails to open for the read
    const day = '2026-12-10';
    const OPUS = 'claude-opus-5-5';
    writeFileSync(join(factsDir, `${day}.json`), JSON.stringify({
      schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day, from: `${day}T08:00:00.000Z`, to: '2026-12-11T08:00:00.000Z',
      dataThrough: '2026-12-11T07:59:00.000Z', scanFrom: `${day}T08:00:00.000Z`, computedAt: '2026-12-11T09:00:00.000Z',
      weightsUsed: { [OPUS]: { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 } },
      rows: [{ hour: `${day}T10:00:00.000Z`, sid: 's1', proj: 'p', cwd: null, tok: { [OPUS]: { m: [20, 0, 0, 0, 0, 1], s: [0, 0, 0, 0, 0, 0] } }, pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0 }],
      spawns: [],
    }));
    const real = fs.openSync;
    const m = mock.method(fs, 'openSync', (p, ...rest) => {
      if (typeof p === 'string' && p.endsWith('usage-config-digests.jsonl') && rest[0] === 'r') throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
      return real(p, ...rest);
    });
    syncBuiltinESMExports();
    let r;
    try { r = runAnalysis({
      root, nowT: Date.parse('2026-12-14T12:00:00Z'), metrics: () => null, cwds: [],
      efficiency: { git: () => null, transcriptsRoot: join(fx.dir, 't'), accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) },
    }); } finally { m.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(r.error, undefined);
    const mark = incompleteOf(readResult(root, day));
    assert.ok(mark, 'the day is marked incomplete');
    assert.ok(mark.fields.includes('inputs'));
    assert.match(mark.inputs[0].file, /usage-config-digests\.jsonl$/);
    assert.match(incompleteText(mark), /input file not read \(usage-config-digests\.jsonl\)/);
  } finally { fx.cleanup(); }
});

test('daily checkup: an unreadable spawn log marks the index incomplete and is counted; a missing one is neither', () => {
  const fx = makeFixture();
  try {
    const ok = spawnRowIndex([]);
    assert.equal(ok.incomplete, false);
    mkdirSync(join(telemetryDir(), 'spawns.jsonl'), { recursive: true });
    const unread = [];
    const idx = spawnRowIndex(unread);
    assert.equal(idx.incomplete, true);
    assert.equal(unread.length, 1);
  } finally { fx.cleanup(); }
});
