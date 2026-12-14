// Measuring scripts never read less than they claim (0.36.21): a log that cannot be read is counted and said, a big one is read in full.
// An unreadable file is made by putting a directory where the log should be. Synthetic fixtures only.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSamples, main as calibrate } from '../scripts/calibrate-weights.mjs';
import { readJsonl, collectTelemetry } from '../scripts/lib/feature-ledger-lib.mjs';
import { readMeterSamples, historyRecord, usagePaths } from '../scripts/lib/usage/runner.mjs';
import { longRuns } from '../scripts/long-runs.mjs';
import { compactionRecordsOfFile } from '../scripts/lib/usage/efficiency.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'silent-readers-'));
const meterLine = (ts, pct) => JSON.stringify({ ts, rate_limits: { seven_day: { used_percentage: pct, resets_at: 1793030400 } } });

test('calibrator: a meter-sample file that cannot be read is a named gap, a missing one is not, and --apply writes nothing', () => {
  const d = tmp();
  try {
    const bad = join(d, 'samples.jsonl');
    mkdirSync(bad);
    const gaps = [];
    assert.deepEqual(readSamples(bad, gaps), []);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].file, 'samples.jsonl');
    assert.match(gaps[0].reason, /could not be read to its end: \w+/);
    const none = [];
    readSamples(join(d, 'missing.jsonl'), none);
    assert.deepEqual(none, [], 'a missing file is nothing');
    mkdirSync(join(d, 'projects'));
    const out = [];
    const log = console.log;
    console.log = (...a) => out.push(a.join(' '));
    let status;
    try { status = calibrate(['--projects', join(d, 'projects'), '--samples', bad, '--json', '--apply']); } finally { console.log = log; }
    assert.equal(status, 2);
    const j = JSON.parse(out.join('\n'));
    assert.equal(j.gaps[0].session, 'plan-meter samples');
    assert.match(j.applyBlocked, /wrote nothing/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('feature ledger: readJsonl and collectTelemetry count a log that cannot be read, and a missing log is nothing', async () => {
  const d = tmp();
  try {
    mkdirSync(join(d, 'denials.jsonl'));
    const unread = [];
    assert.deepEqual(readJsonl(join(d, 'denials.jsonl'), 'at', 0, Infinity, unread), []);
    assert.equal(unread.length, 1);
    assert.equal(readJsonl(join(d, 'nope.jsonl'), 'at', 0, Infinity, unread).length, 0);
    assert.equal(unread.length, 1, 'missing: not counted');
    const un2 = [];
    await collectTelemetry(d, 0, Date.now(), { unread: un2 });
    assert.equal(un2.length, 1);
    assert.match(un2[0].file, /denials\.jsonl$/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('usage runner: meter samples over 32 MB are read in full, and an unreadable meter or history log is counted', () => {
  const d = tmp();
  try {
    const p = usagePaths(d);
    mkdirSync(join(d, 'state'), { recursive: true });
    const fd = openSync(p.meter, 'w');
    const pad = `${JSON.stringify({ ts: '2026-11-01T00:00:00Z', other: 'x'.repeat(1 << 20) })}\n`;
    for (let i = 0; i < 34; i++) writeSync(fd, pad); // more than 32 MB of other lines
    writeSync(fd, `${meterLine('2026-11-01T10:00:00Z', 12)}\n`);
    closeSync(fd);
    const unread = [];
    const rows = readMeterSamples(d, unread);
    assert.equal(rows.length, 1, 'the sample after the 32 MB mark is read');
    assert.equal(rows[0].pct, 12);
    assert.deepEqual(unread, []);
    rmSync(p.meter);
    mkdirSync(p.meter);
    assert.deepEqual(readMeterSamples(d, unread), []);
    assert.equal(unread.length, 1);
    mkdirSync(p.history);
    assert.equal(historyRecord(d, '2026-11-01', unread), null);
    assert.equal(unread.length, 2);
    assert.equal(historyRecord(join(d, 'elsewhere'), '2026-11-01', unread), null);
    assert.equal(unread.length, 2, 'a missing log is nothing');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('long-runs: an unreadable log is said in the output and a missing one is not', () => {
  const d = tmp();
  try {
    const bad = join(d, 'long-runs.jsonl');
    mkdirSync(bad);
    const r = longRuns({ file: bad, now: Date.parse('2026-11-01T12:00:00Z') });
    assert.equal(r.runs.length, 0);
    assert.match(r.unread, /^1 file not read: long-runs\.jsonl$/);
    assert.equal(longRuns({ file: join(d, 'missing.jsonl'), now: Date.now() }).unread, undefined);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('efficiency: compactionRecordsOfFile uses the shared reader and throws on a file it cannot read', () => {
  const d = tmp();
  try {
    const f = join(d, 's.jsonl');
    writeFileSync(f, `${JSON.stringify({ type: 'user' })}\n${JSON.stringify({ type: 'system', subtype: 'compact_boundary', n: 1 })}`);
    assert.equal(compactionRecordsOfFile(f, { chunkBytes: 5 }).length, 1);
    mkdirSync(join(d, 'dir.jsonl'));
    assert.throws(() => compactionRecordsOfFile(join(d, 'dir.jsonl')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});
