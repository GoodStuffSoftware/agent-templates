// 0.36.21: telemetry and event files are read whole, whatever their size. spawns.jsonl passed the old 32 MiB (events) and was
// near the 48 MiB (telemetry, tail read) caps; both now read line by line. Fixtures are about 50 MB of padding rows in a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';
import { makeFixture } from './helpers.mjs';
import { loadEventSources } from '../scripts/lib/usage/events.mjs';
import { readRows } from '../scripts/lib/usage/telemetry.mjs';

const pad = 'é'.repeat(128 * 1024); // 256 KB per row, 2-byte characters
const rows = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ at: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`, i, pad })).join('\n') + '\n';

test('readRows reads a file over 48 MiB from its first row, and a missing file as null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ult-'));
  try {
    const file = join(dir, 'spawns.jsonl');
    writeFileSync(file, `${rows(200)}{"torn":`); // about 50 MB and a torn last line
    const r = readRows(file);
    assert.equal(r.length, 200);
    assert.equal(r[0].i, 0);
    assert.equal(r[199].i, 199);
    assert.equal(readRows(join(dir, 'none.jsonl')), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadEventSources reads spawns.jsonl over 32 MiB in full', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ult-'));
  try {
    mkdirSync(join(dir, 'telemetry'));
    writeFileSync(join(dir, 'telemetry', 'spawns.jsonl'), rows(150)); // about 38 MB
    const s = loadEventSources(dir);
    assert.equal(s.spawnRows().length, 150);
    assert.deepEqual(s.configRows(), []); // no file: none
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// decision-register.readSpawnRows read only the last 32 MB; daily-checkup.spawnRowIndex returned nothing over 64 MB.
test('readSpawnRows (decision register) keeps the first row of a file over 32 MiB', async () => {
  const { readSpawnRows } = await import('../scripts/lib/decision-register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ult-'));
  try {
    const file = join(dir, 'spawns.jsonl');
    writeFileSync(file, `${rows(150)}{"torn":`); // about 38 MB
    const r = readSpawnRows(file, { foldVerdicts: false });
    assert.equal(r.length, 150);
    assert.equal(r[0].i, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('spawnRowIndex (daily checkup) reads a spawns.jsonl over 64 MB', async () => {
  const { spawnRowIndex } = await import('../scripts/lib/daily-checkup.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ult-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  try {
    const mk = (i) => JSON.stringify({ tool_use_id: `toolu_${i}`, fit: 'ok', declared_type: 'research', pad });
    mkdirSync(join(dir, "telemetry")); writeFileSync(join(dir, "telemetry", "spawns.jsonl"), Array.from({ length: 280 }, (_, i) => mk(i)).join('\n') + '\n'); // about 72 MB
    process.env.AGENT_COMPANION_STATE_DIR = dir;
    const idx = spawnRowIndex();
    assert.equal(idx.fit.toolu_0, 'ok');
    assert.equal(idx.type.toolu_279, 'research');
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// The false "unexercised" alarm: the only row that matched a premise sat before the last 32 MB of spawns.jsonl.
test('runRegister: a premise whose only matching row lies before the last 32 MiB is not unexercised', async () => {
  const { runRegister, readState } = await import('../scripts/lib/decision-register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ult-'));
  const fx = makeFixture();
  try {
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(join(fx.stateDir, 'rollout.json'), JSON.stringify({ r: '2026-10-12T00:00:00Z' }));
    const register = {
      schema: 'agent-companion/decision-register', version: 1,
      decisions: [{
        id: 'trial-x', title: 'Trial X', status: 'active', decided: '2026-10-12', rolloutId: 'r', decision: 'x', reverse: 'y',
        premises: [{ id: 'p1', text: 'p', label: 'M' }], evidence: ['e'],
        triggers: [{ id: 'ex', premise: 'p1', kind: 'exercise', source: 'spawns', afterDays: 3, where: { declared_type: 'marker' }, expect: {} }],
      }],
    };
    writeFileSync(join(dir, 'register.json'), JSON.stringify(register));
    const marker = `${JSON.stringify({ at: '2026-10-20T00:00:00Z', declared_type: 'marker' })}\n`;
    const run = (name, withMarker) => {
      const spawnsFile = join(dir, `${name}-spawns.jsonl`);
      writeFileSync(spawnsFile, (withMarker ? marker : '') + rows(150)); // about 38 MB: the marker row is outside the last 32 MiB
      const stateFile = join(dir, `${name}-state.json`);
      const r = runRegister({
        nowT: Date.parse('2026-12-01T00:00:00Z'), force: true, registerFile: join(dir, 'register.json'), spawnsFile,
        stateFile, detailFile: join(dir, `${name}-detail.md`), historyFile: join(dir, 'none.jsonl'),
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      return { r, state: readState(stateFile) };
    };
    const hit = run('hit', true);
    assert.deepEqual(hit.r.newFlags, []);
    assert.equal(Object.keys(hit.state.flags).filter((k) => k.endsWith('@unexercised')).length, 0);
    const miss = run('miss', false); // control: without the marker row the alarm is right
    assert.deepEqual(miss.r.newFlags, ['trial-x/ex@unexercised']);
  } finally { fx.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});
