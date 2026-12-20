// Checks that read transcripts say what they could not read: the telemetry coverage check, the scout's enforcement signals and
// the cache lifetime check. Unreadable files are simulated by an injected reader that throws (a file mode cannot do it on Windows);
// in this process open() is mocked to fail for one path; the scout runs as its own process, so a small preload
// (fixtures/fail-open/preload.mjs) does the same there.
// Temp fixtures only; no big files.
import './isolate.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, appendFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { makeFixture, runScript } from './helpers.mjs';
import { telemetryCoverage } from '../scripts/lib/coverage.mjs';
import { readLines } from '../scripts/lib/read-lines.mjs';
import { computeCacheTtl } from '../scripts/lib/cache-ttl.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';

const agentLine = (ts, id) => JSON.stringify({
  type: 'assistant', timestamp: ts,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] },
});
// open() fails with EIO for any path that ends with `name`; every other path opens as usual.
function failOpenFor(name) {
  const real = fs.openSync;
  const m = mock.method(fs, 'openSync', (p, ...rest) => {
    if (typeof p === 'string' && p.replace(/\\/g, '/').endsWith(name)) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return real(p, ...rest);
  });
  syncBuiltinESMExports();
  return () => { m.mock.restore(); syncBuiltinESMExports(); };
}
const failOn = (piece) => (f, o) => { if (f.includes(piece)) throw new Error('EACCES'); return readLines(f, o); };

function twoFiles(dir, now) {
  const root = join(dir, 'projects', 'p');
  mkdirSync(root, { recursive: true });
  const day = (n) => new Date(now.getTime() - n * 86400000);
  const good = join(root, 'good-file.jsonl');
  const bad = join(root, 'bad-file.jsonl');
  writeFileSync(good, `${agentLine(day(1).toISOString(), 'toolu_good')}\n`);
  writeFileSync(bad, `${agentLine(day(3).toISOString(), 'toolu_bad')}\n`);
  utimesSync(good, day(1), day(1));
  utimesSync(bad, day(3), day(3));
  return { root: join(dir, 'projects'), day };
}

test('coverage: an unreadable file is not counted as read, is named, and makes its days unknown', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const { root, day } = twoFiles(dir, now);
    const r = await telemetryCoverage({ days: 7, now, transcriptsRoot: root, reader: failOn('bad-file') });
    assert.equal(r.notRead.files, 1);
    assert.match(r.notRead.sentence, /^1 file not read: .*bad-file\.jsonl$/);
    assert.equal(r.scope.readFiles, 1, 'the failed file is not a read file');
    assert.equal(r.scope.sentence, '', 'nothing was left out by a limit');
    const by = Object.fromEntries(r.days.map((d) => [d.day, d]));
    const failedDay = day(3).toISOString().slice(0, 10);
    assert.equal(by[failedDay].transcriptSpawns, 0, 'nothing from the failed file is counted');
    assert.equal(by[failedDay].status, 'unknown', 'not idle: the unread file may hold spawns');
    assert.ok(r.unknownDays >= 1);
  } finally { cleanup(); }
});

test('coverage: every file readable gives notRead.files 0 and an empty sentence', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const { root } = twoFiles(dir, now);
    const r = await telemetryCoverage({ days: 7, now, transcriptsRoot: root });
    assert.equal(r.notRead.files, 0);
    assert.equal(r.notRead.sentence, '');
    assert.equal(r.scope.readFiles, 2);
  } finally { cleanup(); }
});

test('coverage: a file that fails half way adds nothing to the counts', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date('2026-05-10T12:00:00.000Z');
    const { root, day } = twoFiles(dir, now);
    const halfway = function* (f, o) {
      if (!f.includes('bad-file')) { yield* readLines(f, o); return; }
      yield* readLines(f, o);
      throw new Error('EIO');
    };
    const r = await telemetryCoverage({ days: 7, now, transcriptsRoot: root, reader: halfway });
    assert.equal(r.notRead.files, 1);
    const by = Object.fromEntries(r.days.map((d) => [d.day, d]));
    assert.equal(by[day(3).toISOString().slice(0, 10)].transcriptSpawns, 0);
  } finally { cleanup(); }
});

test('coverage: a spawns.jsonl that cannot be read is counted as a file not read and named', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date();
    const { root, day } = twoFiles(dir, now);
    mkdirSync(telemetryDir(), { recursive: true });
    appendFileSync(join(telemetryDir(), 'spawns.jsonl'), `${JSON.stringify({ v: 2, at: day(1).toISOString(), session_id: 's', model: 'sonnet' })}\n`);
    const ok = await telemetryCoverage({ days: 7, now, transcriptsRoot: root });
    assert.equal(ok.notRead.files, 0);
    const restore = failOpenFor('spawns.jsonl');
    try {
      const r = await telemetryCoverage({ days: 7, now, transcriptsRoot: root });
      assert.equal(r.notRead.files, 1);
      assert.match(r.notRead.sentence, /^1 file not read: .*spawns\.jsonl$/);
    } finally { restore(); }
  } finally { cleanup(); }
});

// --- the scout -------------------------------------------------------------------

const PRELOAD = pathToFileURL(fileURLToPath(new URL('./fixtures/fail-open/preload.mjs', import.meta.url))).href;
// The scout gets env that makes open() fail for the bad file; the file stays where it is and is discovered as usual.
const UNREADABLE_ENV = { NODE_OPTIONS: `--import ${PRELOAD}`, AC_TEST_FAIL_OPEN_SUFFIX: 'p/bad-file.jsonl' };

function runScout(dir, root, env = {}) {
  const res = runScript('scripts/detect.mjs', [], {
    cwd: dir, timeout: 90000,
    env: { AGENT_COMPANION_TRANSCRIPTS_ROOT: root, ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.json);
  return (res.json.signals || []).filter((s) => s.kind === 'enforcement_silent' || s.kind === 'enforcement_unchecked');
}

test('scout: unread files with no bad day are still said (enforcement_unchecked)', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date();
    const { root, day } = twoFiles(dir, now);
    // the good day has a matching telemetry row: no silent or partial day
    mkdirSync(telemetryDir(), { recursive: true });
    appendFileSync(join(telemetryDir(), 'spawns.jsonl'), `${JSON.stringify({ v: 2, at: day(1).toISOString(), session_id: 's', model: 'sonnet' })}\n`);
    const sigs = runScout(dir, root, UNREADABLE_ENV);
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0].kind, 'enforcement_unchecked');
    assert.match(sigs[0].detail, /1 file not read: /);
    assert.match(sigs[0].detail, /day\(s\) unknown/);
  } finally { cleanup(); }
});

test('scout: nothing unread and no bad day gives no signal; a bad day carries the unread sentence too', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date();
    const { root, day } = twoFiles(dir, now);
    mkdirSync(telemetryDir(), { recursive: true });
    appendFileSync(join(telemetryDir(), 'spawns.jsonl'), `${JSON.stringify({ v: 2, at: day(1).toISOString(), session_id: 's', model: 'sonnet' })}\n`);
    assert.equal(runScout(dir, root).filter((s) => s.kind === 'enforcement_unchecked').length, 0);
    // now the good file's day has no telemetry row: a silent day, with the unread file named in the same signal
    const { dir: dir2, cleanup: cleanup2 } = makeFixture();
    try {
      const f = twoFiles(dir2, now);
      const sigs = runScout(dir2, f.root, UNREADABLE_ENV);
      assert.equal(sigs.length, 1);
      assert.equal(sigs[0].kind, 'enforcement_silent');
      assert.match(sigs[0].detail, /1 file not read: /);
    } finally { cleanup2(); }
  } finally { cleanup(); }
});

// --- the cache lifetime check ------------------------------------------------------

const T0 = Date.parse('2026-09-01T00:00:00.000Z');
function writeSub(root, name, ts) {
  const subDir = join(root, 'proj-a', `sess-${name}`, 'subagents');
  mkdirSync(subDir, { recursive: true });
  const path = join(subDir, `agent-${name}.jsonl`);
  const t = new Date(T0 + ts).toISOString();
  writeFileSync(path, `${JSON.stringify({ type: 'user', timestamp: t, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } })}\n`
    + `${JSON.stringify({ type: 'assistant', timestamp: t, requestId: `r-${name}`, message: { id: `r-${name}`, model: 'claude-sonnet-5-20260101', usage: { input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 }, cache_read_input_tokens: 0, output_tokens: 5 }, content: [{ type: 'text', text: 'ok' }] } })}\n`);
  writeFileSync(join(subDir, `agent-${name}.meta.json`), JSON.stringify({ agentType: 'worker', model: 'sonnet' }));
  utimesSync(path, new Date(T0 + ts), new Date(T0 + ts));
}

test('cache-ttl: a file the reader fails on is not counted as read, is named in the result and the basis', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSub(root, 'one', 1000);
    writeSub(root, 'two', 2000);
    const { readTranscript } = await import('../scripts/lib/transcripts.mjs');
    const reader = (p, o) => { if (p.includes('agent-two')) throw new Error('EACCES'); return readTranscript(p, o); };
    const r = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root, reader });
    assert.equal(r.notRead.files, 1);
    assert.match(r.notRead.sentence, /^1 file not read: .*agent-two\.jsonl$/);
    assert.equal(r.subagentRequestsScanned, 1, 'only the readable file counts');
    assert.equal(r.scope.readFiles, 1);
    assert.equal(r.scope.sentence, '', 'no cap left anything out');
    assert.match(r.verdictBasis, /1 file not read/);
  } finally { cleanup(); }
});

test('cache-ttl: a reader that reports stats.failed counts the file as not read; all readable gives none', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSub(root, 'one', 1000);
    const { readTranscript } = await import('../scripts/lib/transcripts.mjs');
    const failed = async (p, o) => { const x = await readTranscript(p, o); return { ...x, stats: { ...x.stats, failed: 'EACCES' } }; };
    const r = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root, reader: failed });
    assert.equal(r.notRead.files, 1);
    const ok = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root });
    assert.equal(ok.notRead.files, 0);
    assert.equal(ok.notRead.sentence, '');
    assert.equal(ok.verdictBasis, '');
  } finally { cleanup(); }
});

test('cache-ttl: a file of blank lines is read, not reported; a file open() fails on is not read', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSub(root, 'one', 1000);
    const blank = join(root, 'proj-a', 'sess-two', 'subagents', 'agent-two.jsonl');
    mkdirSync(join(root, 'proj-a', 'sess-two', 'subagents'), { recursive: true });
    writeFileSync(blank, '\n\n\n');
    utimesSync(blank, new Date(T0 + 2000), new Date(T0 + 2000));
    const ok = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root });
    assert.equal(ok.notRead.files, 0, 'blank lines are not a failed read');
    assert.equal(ok.scope.readFiles, 2);
    writeSub(root, 'three', 3000);
    const restore = failOpenFor('agent-three.jsonl');
    try {
      const bad = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root });
      assert.equal(bad.notRead.files, 1);
      assert.match(bad.notRead.sentence, /agent-three\.jsonl/);
    } finally { restore(); }
  } finally { cleanup(); }
});

test('cache-ttl: a cap that leaves files out says what it left out and does not hide files that were not read', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const root = join(dir, 'projects');
    writeSub(root, 'old', 1000);
    writeSub(root, 'new', 2000);
    const { readTranscript } = await import('../scripts/lib/transcripts.mjs');
    const reader = (p, o) => { if (p.includes('agent-new')) throw new Error('EACCES'); return readTranscript(p, o); };
    const r = await computeCacheTtl({ days: 30, now: new Date(T0 + 86400000), transcriptsRoot: root, maxFiles: 1, reader });
    assert.match(r.scope.sentence, /1 older file left out/);
    assert.equal(r.notRead.files, 1);
    assert.match(r.verdictBasis, /1 older file left out; 1 file not read/);
  } finally { cleanup(); }
});

test('coverage check: days left unknown by the time limit make the status warn, not ok', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date();
    const { root } = twoFiles(dir, now);
    process.env.AGENT_COMPANION_TRANSCRIPTS_ROOT = root;
    const { CHECKS } = await import('../scripts/checks.mjs');
    const check = CHECKS.find((c) => c.id === 'telemetry-coverage');
    const r = await check.run({ days: 7, coverageMaxMs: -1 });
    assert.ok(r.data.days.some((d) => d.status === 'unknown'), 'the cut leaves days unknown');
    assert.equal(r.status, 'warn');
  } finally { delete process.env.AGENT_COMPANION_TRANSCRIPTS_ROOT; cleanup(); }
});

test('model mismatch check: a spawns.jsonl that cannot be read warns and says so, never ok or a quiet skip', async () => {
  const { dir, cleanup } = makeFixture();
  try {
    const now = new Date();
    const { root, day } = twoFiles(dir, now);
    process.env.AGENT_COMPANION_TRANSCRIPTS_ROOT = root;
    mkdirSync(telemetryDir(), { recursive: true });
    appendFileSync(join(telemetryDir(), 'spawns.jsonl'), `${JSON.stringify({ v: 2, at: day(1).toISOString(), session_id: 's', model: 'sonnet' })}\n`);
    const { CHECKS } = await import('../scripts/checks.mjs');
    const check = CHECKS.find((c) => c.id === 'model-resolution-mismatch');
    const restore = failOpenFor('spawns.jsonl');
    try {
      const r = await check.run({ days: 7 });
      assert.equal(r.status, 'warn');
      assert.ok(r.findings.some((f) => /spawn log: .*spawns\.jsonl/.test(f)), r.findings.join(' | '));
    } finally { restore(); }
  } finally { delete process.env.AGENT_COMPANION_TRANSCRIPTS_ROOT; cleanup(); }
});
