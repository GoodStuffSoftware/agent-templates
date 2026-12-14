// 0.36.21: telemetry and event files are read whole, whatever their size. spawns.jsonl passed the old 32 MiB (events) and was
// near the 48 MiB (telemetry, tail read) caps; both now read line by line. Fixtures are about 50 MB of padding rows in a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
