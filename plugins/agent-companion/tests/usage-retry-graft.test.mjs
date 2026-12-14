// A retry of an incomplete usage day replaces only efficiency.compactions, the incomplete mark and valueHistory; and the finder for a
// transcript that moved to another project folder. Synthetic facts and transcripts in a temp dir; invented ids only.
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { runAnalysis, readResult, resultPath } from '../scripts/lib/usage/runner.mjs';
import { transcriptLocator } from '../scripts/lib/usage/efficiency.mjs';

const SPEC = { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 };
const OPUS = 'claude-opus-5-5';
const NOW = Date.parse('2026-12-14T12:00:00Z');
const zero = () => [0, 0, 0, 0, 0, 0];
const tok = (u) => [u, 0, 0, 0, 0, 1];
const boundary = (sid, ts) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', timestamp: ts, sessionId: sid, version: '2.1.326',
  compactMetadata: { trigger: 'auto', preTokens: 200000, postTokens: 20000 },
});
const nextDay = (day) => new Date(Date.parse(`${day}T08:00:00Z`) + 86400000).toISOString().slice(0, 10);

function setup(fx) {
  const root = join(fx.dir, 'root');
  const factsDir = join(root, 'state', 'usage-facts');
  const tdir = join(fx.dir, 'transcripts');
  mkdirSync(factsDir, { recursive: true });
  mkdirSync(join(tdir, 'proj-a'), { recursive: true });
  mkdirSync(join(tdir, 'proj-b'), { recursive: true });
  const writeFacts = (day, u = 20) => writeFileSync(join(factsDir, `${day}.json`), JSON.stringify({
    schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day, from: `${day}T08:00:00.000Z`, to: `${nextDay(day)}T08:00:00.000Z`,
    dataThrough: `${nextDay(day)}T07:59:00.000Z`, scanFrom: `${day}T08:00:00.000Z`, computedAt: `${nextDay(day)}T09:00:00.000Z`, weightsUsed: { [OPUS]: SPEC },
    rows: [{
      hour: `${day}T10:00:00.000Z`, sid: `sess-${day}`, proj: 'proj-a', cwd: null, tok: { [OPUS]: { m: tok(u), s: zero() } },
      pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0,
    }],
    spawns: [],
  }));
  const body = (day, n) => `${Array.from({ length: n }, (_, i) => boundary(`sess-${day}`, `${day}T1${i}:30:00Z`)).join('\n')}\n`;
  const put = (proj, day, n) => writeFileSync(join(tdir, proj, `sess-${day}.jsonl`), body(day, n));
  const run = (extra = {}) => runAnalysis({
    root, nowT: NOW, metrics: () => null, cwds: [],
    efficiency: { git: () => null, transcriptsRoot: tdir, accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) }, ...extra,
  });
  return { root, tdir, writeFacts, put, run };
}

const strip = (res) => { const c = JSON.parse(JSON.stringify(res)); delete c.incomplete; delete c.valueHistory; delete c.efficiency.compactions; c.summary.lines = c.summary.lines.filter((l) => !l.startsWith('data: ')); return c; }; // the data line follows the mark and the correction

test('a retry replaces only the compactions, the mark and the value history: the rest of the stored day stays byte for byte', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const day = '2026-12-12'; // inside the revision window, inputs unchanged: a plain recompute would also rewrite the other parts
    s.writeFacts(day);
    s.run();
    // tamper with a stored value the recompute would rebuild; the graft must leave it as stored
    const p = resultPath(s.root, day);
    const stored = JSON.parse(readFileSync(p, 'utf8'));
    stored.totals.units = 999;
    writeFileSync(p, `${JSON.stringify(stored)}\n`);
    const before = readResult(s.root, day);
    assert.ok(before.incomplete);
    s.put('proj-a', day, 2);
    assert.deepEqual(s.run().computed, [day]);
    const after = readResult(s.root, day);
    assert.equal(after.efficiency.compactions.total, 2);
    assert.equal(after.incomplete, undefined);
    assert.equal(after.valueHistory.length, 1);
    assert.equal(after.totals.units, 999);
    assert.deepEqual(strip(after), strip(before));
  } finally { fx.cleanup(); }
});

test('a day whose other inputs shrank since keeps its other values after a retry', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const day = '2026-11-20'; // older than the revision window: only a retry touches it
    s.writeFacts(day);
    s.run();
    const before = readResult(s.root, day);
    assert.ok(before.incomplete);
    s.writeFacts(day, 3); // the facts shrank (the source of the usage figures changed)
    s.put('proj-a', day, 1);
    assert.deepEqual(s.run().computed, [day]);
    const after = readResult(s.root, day);
    assert.equal(after.efficiency.compactions.total, 1);
    assert.equal(after.totals.units, before.totals.units, 'units stay as stored');
    assert.equal(after.inputsDigest, before.inputsDigest);
    assert.deepEqual(strip(after), strip(before));
  } finally { fx.cleanup(); }
});

test('a day whose facts are gone is left as it is by a retry (nothing to read the sessions from)', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const day = '2026-11-20';
    s.writeFacts(day);
    s.run();
    const raw = readFileSync(resultPath(s.root, day), 'utf8');
    renameSync(join(s.root, 'state', 'usage-facts', `${day}.json`), join(fx.dir, 'elsewhere.json'));
    s.put('proj-a', day, 1);
    s.run();
    assert.equal(readFileSync(resultPath(s.root, day), 'utf8'), raw);
  } finally { fx.cleanup(); }
});

test('a transcript that moved to another project folder is found and read; one that is nowhere stays gone', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    const moved = '2026-12-10'; const gone = '2026-12-11';
    s.writeFacts(moved); s.writeFacts(gone);
    s.put('proj-b', moved, 2); // the stored folder is proj-a
    const r = s.run();
    assert.equal(r.error, undefined);
    const m = readResult(s.root, moved);
    assert.equal(m.efficiency.compactions.total, 2);
    assert.equal(m.efficiency.compactions.unreadable, 0);
    assert.equal(m.incomplete, undefined);
    const g = readResult(s.root, gone);
    assert.equal(g.efficiency.compactions.unreadable, 1);
    assert.equal(g.incomplete.unread[0].why, 'missing');
  } finally { fx.cleanup(); }
});

test('the finder: a moved file is found, the larger file wins when the id is in two folders, a missing id is null, one listing per finder', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'tr');
    for (const d of ['p1', 'p2', 'p3']) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'p2', 'moved.jsonl'), 'x\n');
    writeFileSync(join(root, 'p1', 'twin.jsonl'), 'short\n');
    writeFileSync(join(root, 'p3', 'twin.jsonl'), 'a much longer file than the other\n');
    const locate = transcriptLocator(root);
    assert.equal(locate('moved'), join(root, 'p2', 'moved.jsonl'));
    assert.equal(locate('twin'), join(root, 'p3', 'twin.jsonl'), 'the larger of the two');
    assert.equal(locate('nope'), null);
    writeFileSync(join(root, 'p1', 'late.jsonl'), 'y\n');
    assert.equal(locate('late'), null, 'folders are listed once, at the first question');
    assert.equal(transcriptLocator(join(root, 'absent'))('moved'), null);
    assert.equal(transcriptLocator('')('moved'), null);
  } finally { fx.cleanup(); }
});
