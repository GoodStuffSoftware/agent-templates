// 0.36.21: the release watch reads worker transcripts and telemetry tails of any size, and names a worker transcript it cannot read.
// Fixtures are timestamps and counts only; the biggest file is a few MB (the reader is chunked, so a line longer than a chunk and a
// multi-byte character across a chunk end are made with the real 1 MiB chunk, never with a file of hundreds of MB).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const MIN = 60e3; const HOUR = 3600e3;
const T = Date.parse('2026-12-09T07:30:00Z');
const FROM = Date.parse('2026-12-10T03:30:00Z'); const NOW = Date.parse('2026-12-10T07:30:00Z');
const iso = (t) => new Date(t).toISOString();

let tmp; let telDir; let projDir; let sd;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwl-'));
  telDir = join(tmp, 'tel'); projDir = join(tmp, 'projects'); sd = join(projDir, 'p1', 'sess', 'subagents');
  mkdirSync(join(tmp, 'ac', 'state'), { recursive: true }); mkdirSync(telDir, { recursive: true }); mkdirSync(sd, { recursive: true });
  process.env.AGENT_COMPANION_STATE_DIR = join(tmp, 'ac'); process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
});

const W = await import('../scripts/release-watch.mjs');
const run = () => W.analyze({ T, nowMs: NOW, baseFrom: T - 7 * 24 * HOUR, baseTo: T, winFrom: FROM, telDir, projectsDir: projDir });

// A worker: a start, a padding record of `padChars` characters (`padChar`), then work and an end (the work comes after the padding).
function worker(id, { padChars = 0, padChar = 'x' } = {}) {
  const start = FROM + 10 * MIN;
  const a = (t, content, usage) => ({ type: 'assistant', timestamp: iso(t), requestId: `${id}-${t}`, message: { model: 'claude-sonnet', usage: usage || { input_tokens: 10, output_tokens: 5 }, content } });
  const L = [{ type: 'user', timestamp: iso(start), message: { role: 'user', content: 'Do the invented task.' } }];
  if (padChars) L.push({ type: 'user', timestamp: iso(start + 1000), message: { role: 'user', content: padChar.repeat(padChars) } });
  L.push(a(start + MIN, [{ type: 'text', text: 'working' }], { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 70000 }));
  L.push(a(start + 8 * MIN, [{ type: 'text', text: 'STATUS: done' }]));
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true }));
}

test('a worker transcript with a line longer than one read chunk is read in full: same metrics as a short one', () => {
  worker('a'); writeFileSync(join(telDir, 'spawns.jsonl'), '');
  const small = run();
  assert.equal(small.workers.since.n, 1);
  worker('a', { padChars: 2.5 * (1 << 20) }); // one line of 2.5 MB, the records after it must still count
  const big = run();
  assert.deepEqual(big.workers.since, small.workers.since);
  assert.equal(big.unreadableWorkers, undefined);
});

test('a multi-byte character cut by a chunk end is not damaged (the records after it still count)', () => {
  worker('a'); const small = run();
  for (const padChar of ['é', '中', '\u{1F600}']) { // 2, 3 and 4 bytes: some of them straddle the 1 MiB read boundary
    worker('a', { padChars: (1 << 20) / 2 + 17, padChar });
    const big = run();
    assert.deepEqual(big.workers.since, small.workers.since, padChar);
  }
});

test('a worker transcript that cannot be read is counted and named, and the others still count', () => {
  worker('good');
  mkdirSync(join(sd, 'agent-bad.jsonl')); // listed like a transcript, cannot be read as a file
  const m = run();
  assert.equal(m.workers.since.n, 1);
  assert.deepEqual(m.unreadableWorkers, { n: 1, files: ['agent-bad.jsonl'] });
  assert.equal(W.unreadableText(m.unreadableWorkers), '1 worker transcript could not be read and is not counted: agent-bad.jsonl');
  assert.equal(W.unreadableText({ n: 7, files: ['a', 'b'] }), '7 worker transcripts could not be read and are not counted: a, b and 5 more');
});

test('the printed status names the unreadable worker transcripts of a check', () => {
  const at = NOW + HOUR;
  const installed = { plugins: { 'agent-companion@x': [{ version: '1.2.3', lastUpdated: iso(T) }] } };
  const m = { spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 }, telemetry: {}, bash: { since: { n: 300, realFails: 12, realFailPct: 4, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 20, realFailPct: 4, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 }, queueClears: { since: 0, base: 5, perHour: { since: 0, base: 0.03 } }, workers: { since: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 }, base: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 } }, hookSignatures: { since: {}, base: {} }, unreadableWorkers: { n: 2, files: ['agent-x.jsonl', 'agent-y.jsonl'] } };
  W.tick({ at, installed, run: () => m, holdMinutes: 30 });
  assert.match(W.status(at, { installed }), /2 worker transcripts could not be read and are not counted: agent-x\.jsonl, agent-y\.jsonl/);
});

test('telemetryTimes: a tail larger than one read keeps its multi-byte rows whole and returns the right times', () => {
  const rows = []; const t0 = FROM - 20 * HOUR; const pad = 'é'.repeat(2001); // 2-byte characters: the 4 MiB tail start lands inside one of them
  for (let i = 0; i < 2600; i++) rows.push(JSON.stringify({ at: iso(t0 + i * 60e3 * 1), session_id: 's', pad }));
  writeFileSync(join(telDir, 'bash-exit.jsonl'), rows.join('\n') + '\n'); // about 10 MB
  const times = W.telemetryTimes(telDir, t0 + 2500 * 60e3);
  const want = []; for (let i = 2500; i < 2600; i++) want.push(t0 + i * 60e3);
  want.push(t0 + 2499 * 60e3); // the last row before the window
  assert.deepEqual(times.sort((x, y) => x - y), want.sort((x, y) => x - y));
});

test('hook attachments without a toolUseID or uuid are told apart by timestamp and line (empty lines count), no error', () => {
  const start = FROM + 10 * MIN;
  const att = (t) => ({ type: 'attachment', timestamp: iso(t), attachment: { type: 'hook_non_blocking_error', hookName: 'PreToolUse:Bash', command: 'node invented.mjs', stderr: 'x', exitCode: 1 } });
  const L = [JSON.stringify({ type: 'user', timestamp: iso(start), message: { role: 'user', content: 'Do the invented task.' } }),
    JSON.stringify(att(start + MIN)), '', JSON.stringify(att(start + MIN)), // same timestamp, two lines, an empty line between
    JSON.stringify({ type: 'assistant', timestamp: iso(start + 2 * MIN), requestId: 'r1', message: { model: 'claude-sonnet', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'STATUS: done' }] } })];
  writeFileSync(join(sd, 'agent-na.jsonl'), L.join('\n'));
  writeFileSync(join(sd, 'agent-na.meta.json'), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true }));
  writeFileSync(join(telDir, 'spawns.jsonl'), '');
  const m = run();
  assert.equal(m.workers.since.n, 1);
  assert.equal(m.unreadableWorkers, undefined);
  assert.deepEqual(Object.values(m.hookSignatureEvents.since), [2]);
});
