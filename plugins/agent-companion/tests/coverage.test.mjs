import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { telemetryCoverage } from '../scripts/lib/coverage.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';

function agentToolUseLine(timestamp, id) {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] },
  });
}

function spawnRow(at) {
  return JSON.stringify({ v: 2, at, session_id: `sess-${at}`, model: 'sonnet' });
}

test('telemetryCoverage: silent, partial, ok statuses; today excluded from silent; dedup by tool_use.id', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const projectsRoot = join(dir, 'projects', 'fake-project');
    mkdirSync(projectsRoot, { recursive: true });
    const subagentsDir = join(projectsRoot, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });

    // Day 05-07 (3 days back): SILENT. 2 distinct ids, one re-logged (dup).
    const day07 = [
      agentToolUseLine('2026-05-07T10:00:00.000Z', 'toolu-a1'),
      agentToolUseLine('2026-05-07T10:05:00.000Z', 'toolu-a2'),
      agentToolUseLine('2026-05-07T10:06:00.000Z', 'toolu-a1'), // re-logged duplicate
    ];
    writeFileSync(join(projectsRoot, 'session-1.jsonl'), `${day07.join('\n')}\n`);

    // Day 05-08 (2 days back): PARTIAL. 4 distinct ids, only 1 telemetry row.
    const day08 = [
      agentToolUseLine('2026-05-08T09:00:00.000Z', 'toolu-b1'),
      agentToolUseLine('2026-05-08T09:01:00.000Z', 'toolu-b2'),
      agentToolUseLine('2026-05-08T09:02:00.000Z', 'toolu-b3'),
      agentToolUseLine('2026-05-08T09:03:00.000Z', 'toolu-b4'),
    ];
    writeFileSync(join(projectsRoot, 'session-2.jsonl'), `${day08.join('\n')}\n`);

    // Day 05-09 (1 day back): OK. 2 distinct ids, 2 telemetry rows. Written
    // under */subagents/ to also exercise the recursive walk.
    const day09 = [
      agentToolUseLine('2026-05-09T08:00:00.000Z', 'toolu-c1'),
      agentToolUseLine('2026-05-09T08:01:00.000Z', 'toolu-c2'),
    ];
    writeFileSync(join(subagentsDir, 'agent-x.jsonl'), `${day09.join('\n')}\n`);

    // Day 05-10 (today): would-be silent (2 transcript, 0 telemetry) but must
    // never be reported as `silent` -- only `partial`, with partialDay:true.
    const day10 = [
      agentToolUseLine('2026-05-10T11:00:00.000Z', 'toolu-d1'),
      agentToolUseLine('2026-05-10T11:01:00.000Z', 'toolu-d2'),
    ];
    writeFileSync(join(projectsRoot, 'session-3.jsonl'), `${day10.join('\n')}\n`);

    // Telemetry: only day 05-08 (1 row) and day 05-09 (2 rows).
    const spawnsFile = join(telemetryDir(), 'spawns.jsonl');
    const rows = [
      spawnRow('2026-05-08T09:00:00.000Z'),
      spawnRow('2026-05-09T08:00:00.000Z'),
      spawnRow('2026-05-09T08:01:00.000Z'),
    ];
    appendFileSync(spawnsFile, `${rows.join('\n')}\n`);

    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: projectsRoot });

    const byDay = Object.fromEntries(result.days.map((d) => [d.day, d]));

    assert.equal(byDay['2026-05-07'].status, 'silent');
    assert.equal(byDay['2026-05-07'].transcriptSpawns, 2, 'the re-logged duplicate must be deduped by tool_use.id');
    assert.equal(byDay['2026-05-07'].telemetryRows, 0);

    assert.equal(byDay['2026-05-08'].status, 'partial');
    assert.equal(byDay['2026-05-08'].transcriptSpawns, 4);
    assert.equal(byDay['2026-05-08'].telemetryRows, 1);

    assert.equal(byDay['2026-05-09'].status, 'ok');
    assert.equal(byDay['2026-05-09'].transcriptSpawns, 2);
    assert.equal(byDay['2026-05-09'].telemetryRows, 2);

    assert.notEqual(byDay['2026-05-10'].status, 'silent', 'today must never be reported as silent');
    assert.equal(byDay['2026-05-10'].partialDay, true);

    assert.equal(result.silentDays, 1);
    assert.equal(result.windowDays, 7);
    assert.equal(result.days.length, 7);
  } finally {
    cleanup();
  }
});

// Two sessions: an older file (spawns on 05-05, mtime 05-05) and a newer one
// (spawns on 05-09, mtime 05-09). Telemetry has a row on 05-09 only.
function twoFileFixture(dir) {
  const projectsRoot = join(dir, 'projects', 'fake-project');
  mkdirSync(projectsRoot, { recursive: true });
  const older = join(projectsRoot, 'older.jsonl');
  const newer = join(projectsRoot, 'newer.jsonl');
  writeFileSync(older, `${agentToolUseLine('2026-05-05T10:00:00.000Z', 'toolu_old')}\n`);
  writeFileSync(newer, `${agentToolUseLine('2026-05-09T10:00:00.000Z', 'toolu_new')}\n`);
  utimesSync(older, new Date('2026-05-05T11:00:00.000Z'), new Date('2026-05-05T11:00:00.000Z'));
  utimesSync(newer, new Date('2026-05-09T11:00:00.000Z'), new Date('2026-05-09T11:00:00.000Z'));
  appendFileSync(join(telemetryDir(), 'spawns.jsonl'), `${spawnRow('2026-05-09T10:00:00.000Z')}\n`);
  return projectsRoot;
}

test('nothing left out: no unknown days and an empty scope sentence', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: twoFileFixture(dir) });
    assert.equal(result.unknownDays, 0);
    assert.equal(result.timeCut, false);
    assert.equal(result.scope.sentence, '');
    assert.equal(result.scope.readFiles, 2);
    assert.ok(result.days.every((d) => d.status !== 'unknown'));
  } finally {
    cleanup();
  }
});

test('an injected file limit keeps the newest file, names what was left out, and marks the days the older file could change as unknown', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: twoFileFixture(dir), maxFiles: 1 });
    const byDay = Object.fromEntries(result.days.map((d) => [d.day, d]));
    assert.equal(byDay['2026-05-09'].transcriptSpawns, 1, 'the newest file was read');
    assert.equal(byDay['2026-05-09'].status, 'ok');
    assert.equal(byDay['2026-05-05'].transcriptSpawns, 0, 'the older file was left out');
    assert.equal(byDay['2026-05-05'].status, 'unknown', 'not idle: the left-out file may hold spawns');
    assert.equal(byDay['2026-05-04'].status, 'unknown');
    assert.equal(byDay['2026-05-06'].status, 'idle', 'later than every unread file: fully counted');
    assert.equal(result.unknownDays, 2, 'days 05-04 and 05-05');
    assert.equal(result.truncated, true);
    assert.equal(result.scope.leftOutFiles, 1);
    assert.equal(result.scope.newestFirst, true);
    assert.match(result.scope.sentence, /, the newest files; 1 older file left out$/);
  } finally {
    cleanup();
  }
});

test('the time limit leaves the unread days unknown, never ok or idle, and says so', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: twoFileFixture(dir), maxMs: -1 });
    assert.equal(result.timeCut, true);
    assert.equal(result.scope.readFiles, 0);
    assert.equal(result.scope.leftOutFiles, 2);
    assert.ok(result.scope.sentence.length > 0);
    // the newest unread file is from 05-09: every day up to it is unknown
    const byDay = Object.fromEntries(result.days.map((d) => [d.day, d]));
    assert.equal(byDay['2026-05-09'].status, 'unknown');
    assert.equal(byDay['2026-05-10'].status, 'idle');
  } finally {
    cleanup();
  }
});

test('a silent day stays silent when older files are left out (more spawns only widen the gap)', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const projectsRoot = join(dir, 'projects', 'fake-project');
    mkdirSync(projectsRoot, { recursive: true });
    const f = join(projectsRoot, 'a.jsonl');
    writeFileSync(f, `${agentToolUseLine('2026-05-06T10:00:00.000Z', 'toolu_s')}\n`);
    utimesSync(f, new Date('2026-05-06T11:00:00.000Z'), new Date('2026-05-06T11:00:00.000Z'));
    const g = join(projectsRoot, 'b.jsonl');
    writeFileSync(g, `${agentToolUseLine('2026-05-04T10:00:00.000Z', 'toolu_t')}\n`);
    utimesSync(g, new Date('2026-05-04T11:00:00.000Z'), new Date('2026-05-04T11:00:00.000Z'));
    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: projectsRoot, maxFiles: 1 });
    const byDay = Object.fromEntries(result.days.map((d) => [d.day, d]));
    assert.equal(byDay['2026-05-06'].status, 'silent');
    assert.equal(byDay['2026-05-04'].status, 'unknown');
  } finally {
    cleanup();
  }
});

test('a line longer than a read chunk, and a needle on a line with no trailing newline, are still counted', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const projectsRoot = join(dir, 'projects', 'fake-project');
    mkdirSync(projectsRoot, { recursive: true });
    const filler = JSON.stringify({ type: 'user', timestamp: '2026-05-09T09:00:00.000Z', message: { role: 'user', content: 'x'.repeat(300 * 1024) } });
    const lines = [
      filler,
      agentToolUseLine('2026-05-09T10:00:00.000Z', 'toolu_a'),
      filler,
      JSON.stringify({ type: 'assistant', timestamp: '2026-05-09T11:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200 * 1024) }, { type: 'tool_use', id: 'toolu_big', name: 'Agent', input: {} }] } }),
      agentToolUseLine('2026-05-09T12:00:00.000Z', 'toolu_last'),
    ];
    writeFileSync(join(projectsRoot, 's.jsonl'), lines.join('\n')); // no trailing newline
    const result = await telemetryCoverage({ days: 7, now, transcriptsRoot: projectsRoot });
    const byDay = Object.fromEntries(result.days.map((d) => [d.day, d]));
    assert.equal(byDay['2026-05-09'].transcriptSpawns, 3);
  } finally {
    cleanup();
  }
});
