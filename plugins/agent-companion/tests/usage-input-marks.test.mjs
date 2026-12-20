// Which input files mark a stored day incomplete: a file read once for the whole run marks every day that uses it; a failure of the day's own
// read of the history log marks that day only; a retry of the compactions adds no input file it did not read. Invented data in a temp dir.
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { runAnalysis, readResult } from '../scripts/lib/usage/runner.mjs';
import { incompleteOf } from '../scripts/lib/usage/incomplete.mjs';

const OPUS = 'claude-opus-5-5';
const NOW = Date.parse('2026-12-14T12:00:00Z');
const DAYS = ['2026-12-10', '2026-12-11'];
const nextDay = (day) => new Date(Date.parse(`${day}T08:00:00Z`) + 86400000).toISOString().slice(0, 10);

function setup(fx) {
  const root = join(fx.dir, 'root');
  const factsDir = join(root, 'state', 'usage-facts');
  mkdirSync(factsDir, { recursive: true });
  mkdirSync(join(fx.dir, 't'), { recursive: true });
  writeFileSync(join(root, 'state', 'usage-config-digests.jsonl'), '');
  writeFileSync(join(root, 'state', 'daily-checkup-history.jsonl'), '');
  for (const day of DAYS) {
    writeFileSync(join(factsDir, `${day}.json`), JSON.stringify({
      schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day, from: `${day}T08:00:00.000Z`, to: `${nextDay(day)}T08:00:00.000Z`,
      dataThrough: `${nextDay(day)}T07:59:00.000Z`, scanFrom: `${day}T08:00:00.000Z`, computedAt: `${nextDay(day)}T09:00:00.000Z`,
      weightsUsed: { [OPUS]: { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 } },
      rows: [{ hour: `${day}T10:00:00.000Z`, sid: `s-${day}`, proj: 'p', cwd: null, tok: { [OPUS]: { m: [20, 0, 0, 0, 0, 1], s: [0, 0, 0, 0, 0, 0] } }, pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0 }],
      spawns: [],
    }));
  }
  const run = () => runAnalysis({
    root, nowT: NOW, metrics: () => null, cwds: [],
    efficiency: { git: () => null, transcriptsRoot: join(fx.dir, 't'), accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) },
  });
  return { root, run };
}

// every open of a file ending in `name` for reading fails when fails(n) says so (n counts the opens of that file from 1)
function failing(name, fails, fn) {
  const real = fs.openSync;
  let n = 0;
  const m = mock.method(fs, 'openSync', (p, ...rest) => {
    if (typeof p === 'string' && p.endsWith(name) && rest[0] === 'r') { n += 1; if (fails(n)) throw Object.assign(new Error('injected read failure'), { code: 'EIO' }); }
    return real(p, ...rest);
  });
  syncBuiltinESMExports();
  try { return fn(); } finally { m.mock.restore(); syncBuiltinESMExports(); }
}

test('a file read once for the whole run marks every day that uses it, whatever the order', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    failing('usage-config-digests.jsonl', () => true, () => s.run());
    for (const d of DAYS) {
      const mark = incompleteOf(readResult(s.root, d));
      assert.ok(mark && mark.inputs.some((u) => /usage-config-digests\.jsonl$/.test(u.file)), `${d} is marked`);
    }
  } finally { fx.cleanup(); }
});

const markedDays = (s) => DAYS.filter((d) => { const m = incompleteOf(readResult(s.root, d)); return !!(m && m.inputs && m.inputs.length); });

test('a failed read of the history log marks only the day whose own read it was', () => {
  for (const [open, want] of [[2, [DAYS[0]]], [4, [DAYS[1]]], [1, []]]) { // opens 1 and 3 are the digests' reads, 2 and 4 the days' own
    const fx = makeFixture();
    try {
      const s = setup(fx);
      failing('daily-checkup-history.jsonl', (n) => n === open, () => s.run());
      assert.deepEqual(markedDays(s), want, `open ${open} failed`);
    } finally { fx.cleanup(); }
  }
});

test('a retry of the compactions adds no input file it did not read', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.run(); // both days: the transcript is missing, every input read fine
    assert.equal(incompleteOf(readResult(s.root, DAYS[0])).files, 1);
    mkdirSync(join(fx.dir, 't', 'p'), { recursive: true });
    writeFileSync(join(fx.dir, 't', 'p', `s-${DAYS[0]}.jsonl`), '\n'); // the day's transcript appears
    failing('usage-config-digests.jsonl', () => true, () => s.run()); // while a shared log cannot be read
    const res = readResult(s.root, DAYS[0]);
    assert.ok(Array.isArray(res.valueHistory) && res.valueHistory.length === 1, 'the day was retried');
    assert.equal(incompleteOf(res), null, 'the retry did not read the log, so it does not mark the day for it');
  } finally { fx.cleanup(); }
});
