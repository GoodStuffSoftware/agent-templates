// memory-search.mjs: the output token cap, the query log, and `stats`.
// Every test runs the CLI as a child process against a temp home and a temp
// corpus; nothing here reads the operator's real memory or telemetry.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript, readJsonl } from './helpers.mjs';

const SCRIPT = 'scripts/memory-search.mjs';
const NOW = Date.now();

// A corpus of `n` memory files that all match the query "quokka".
function seedCorpus(dir, n = 8) {
  const mem = join(dir, '.claude', 'projects', 'proj-a', 'memory');
  mkdirSync(mem, { recursive: true });
  for (let i = 0; i < n; i++) {
    const body = `# Note ${i}\n\n${'quokka habitat and diet notes. '.repeat(10 + i)}\nline two of note ${i}\n`;
    writeFileSync(join(mem, `note-${i}.md`), body);
  }
  return mem;
}

function search(fx, args, extraEnv = {}) {
  return runScript(SCRIPT, args, {
    env: {
      AGENT_COMPANION_MEMORY_ROOT: join(fx.dir, '.claude', 'projects'),
      CLAUDE_CODE_SESSION_ID: '',
      AGENT_COMPANION_MEMORY_SEARCH_SOURCE: '',
      ...extraEnv,
    },
    timeout: 30000,
  });
}

const logFile = (fx) => join(fx.stateDir, 'telemetry', 'memory-search.jsonl');
const hitLines = (out) => out.split('\n').filter((l) => /^\s*\d+\.\d{3}\s/.test(l));

test('no cap (--max-tokens 0) prints every hit and no notice', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir);
    const r = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '0']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(hitLines(r.stdout).length, 8);
    assert.ok(!/left out/.test(r.stdout));
    const row = readJsonl(logFile(fx))[0];
    assert.equal(row.truncated, false);
  } finally { fx.cleanup(); }
});

test('a small cap drops whole lower-ranked hits and the last line says how many', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir);
    const full = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '0']);
    const r = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '300']);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    const last = lines[lines.length - 1];
    assert.match(last, /^memory-search: (\d+) more hit\(s\) left out by the 300-token output cap; raise it with --max-tokens/);
    const omitted = Number(/: (\d+) more/.exec(last)[1]);
    const kept = hitLines(r.stdout).length;
    assert.ok(kept >= 1 && omitted >= 1);
    assert.equal(kept + omitted, 8);
    // Whole hits only: every kept line equals the same line of the uncapped output, in rank order.
    const fullLines = full.stdout.trimEnd().split('\n');
    assert.deepEqual(lines.slice(0, lines.length - 1), fullLines.slice(0, lines.length - 1));
    assert.ok(r.stdout.length <= Math.floor(300 * 2.4) + 1);
    const row = readJsonl(logFile(fx)).pop();
    assert.equal(row.truncated, true);
    assert.equal(row.returned_hits, kept);
    assert.equal(row.hits, 8);
  } finally { fx.cleanup(); }
});

test('a cap smaller than the top hit keeps its header line only, never a cut line', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir);
    const full = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '0']).stdout.split('\n');
    const r = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '5']);
    const lines = r.stdout.trimEnd().split('\n');
    assert.equal(lines[0], full[0]);
    assert.match(lines[1], /left out/);
  } finally { fx.cleanup(); }
});

test('the option sets the default cap and the flag beats it', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir);
    const opt = { CLAUDE_PLUGIN_OPTION_MEMORY_SEARCH_MAX_TOKENS: '300' };
    const capped = search(fx, ['quokka', '--scope', 'user'], opt);
    assert.match(capped.stdout, /left out by the 300-token/);
    const flagged = search(fx, ['quokka', '--scope', 'user', '--max-tokens', '0'], opt);
    assert.ok(!/left out/.test(flagged.stdout));
    // Default (2000 tokens) holds all 8 short hits.
    const dflt = search(fx, ['quokka', '--scope', 'user']);
    assert.ok(!/left out/.test(dflt.stdout));
  } finally { fx.cleanup(); }
});

test('a bad --max-tokens exits 2', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir, 1);
    const r = search(fx, ['quokka', '--scope', 'user', '--max-tokens', 'lots']);
    assert.equal(r.status, 2);
  } finally { fx.cleanup(); }
});

test('one log row with the right fields, query capped at 200 chars, no session id when the env has none', () => {
  const fx = makeFixture();
  try {
    const mem = seedCorpus(fx.dir, 3);
    const long = `quokka ${'x'.repeat(300)}`;
    const r = search(fx, [long, '--scope', 'user'], { AGENT_COMPANION_MEMORY_SEARCH_SOURCE: 'test-hook' });
    assert.equal(r.status, 0, r.stderr);
    const rows = readJsonl(logFile(fx));
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(Number.isFinite(Date.parse(row.ts)));
    assert.equal(row.source, 'test-hook');
    assert.equal(row.scope, 'user');
    assert.equal(row.query.length, 200);
    assert.equal(row.hits, 3);
    assert.equal(row.returned_hits, 3);
    assert.equal(row.returned_chars, r.stdout.length + (r.stdout.endsWith('\n') ? 0 : 1));
    assert.equal(row.returned_tokens, Math.ceil(row.returned_chars / 2.4));
    assert.equal(row.truncated, false);
    const sizes = [0, 1, 2].map((i) => Buffer.byteLength(
      `# Note ${i}\n\n${'quokka habitat and diet notes. '.repeat(10 + i)}\nline two of note ${i}\n`));
    assert.equal(row.baseline_chars, sizes.reduce((a, b) => a + b, 0));
    assert.equal(row.files.length, 3);
    assert.ok(row.files.every((f) => f.replace(/\\/g, '/').startsWith(mem.replace(/\\/g, '/'))));
    assert.equal(typeof row.duration_ms, 'number');
    assert.ok(!('session_id' in row));
  } finally { fx.cleanup(); }
});

test('the session id is logged when the Bash environment carries one', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir, 2);
    search(fx, ['quokka', '--scope', 'user'], { CLAUDE_CODE_SESSION_ID: 'sess-1' });
    assert.equal(readJsonl(logFile(fx))[0].session_id, 'sess-1');
  } finally { fx.cleanup(); }
});

test('an unwritable log directory changes neither the output nor the exit code', () => {
  const fx = makeFixture();
  try {
    seedCorpus(fx.dir, 3);
    const ok = search(fx, ['quokka', '--scope', 'user']);
    // Replace the telemetry directory with a plain file so every write under it fails.
    const tel = join(fx.stateDir, 'telemetry');
    rmSync(tel, { recursive: true, force: true });
    writeFileSync(tel, 'not a directory');
    const r = search(fx, ['quokka', '--scope', 'user']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, ok.stdout);
    assert.ok(existsSync(tel));
  } finally { fx.cleanup(); }
});

function row(over) {
  return {
    v: 2, ts: new Date(NOW - 60000).toISOString(), source: 'cli', scope: 'all', query: 'q', hits: 2, returned_hits: 2,
    returned_chars: 240, returned_tokens: 100, truncated: false, baseline_chars: 4800, files: [], duration_ms: 5, ...over,
  };
}

function writeLog(fx, rows) {
  mkdirSync(join(fx.stateDir, 'telemetry'), { recursive: true });
  writeFileSync(logFile(fx), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

test('stats on a fixture log: counts, rates, percentiles, labelled baseline, follow-up unavailable without session ids', () => {
  const fx = makeFixture();
  try {
    writeLog(fx, [
      row({ returned_tokens: 100 }),
      row({ returned_tokens: 200, source: 'hook-x' }),
      row({ returned_tokens: 300, truncated: true }),
      row({ returned_tokens: 40, hits: 0, returned_hits: 0, baseline_chars: 0 }),
      row({ ts: new Date(NOW - 20 * (24 * 3600 * 1000)).toISOString(), returned_tokens: 9999 }),
    ]);
    const r = search(fx, ['stats']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /queries\s+: 5 \(cli 4, hook-x 1\)/);
    assert.match(r.stdout, /zero-hit rate\s+: 20\.0%/);
    assert.match(r.stdout, /truncation rate\s+: 20\.0%/);
    assert.match(r.stdout, /median 200, p90 9999/);
    assert.match(r.stdout, /versus reading the hit files in full \(upper bound, not a measured saving\)/);
    assert.match(r.stdout, /follow-up read rate: unavailable: no logged row carries a session id/);

    const recent = search(fx, ['stats', '--since', '7d']);
    assert.match(recent.stdout, /queries\s+: 4 \(cli 3, hook-x 1\)/);
    assert.match(recent.stdout, /median 100, p90 300/);
    assert.equal(search(fx, ['stats', '--since', 'soon']).status, 2);
    assert.ok(!existsSync(join(fx.stateDir, 'telemetry', 'nothing')));
  } finally { fx.cleanup(); }
});

test('stats follow-up read rate comes from the session transcript within 10 minutes', () => {
  const fx = makeFixture();
  try {
    const target = join(fx.dir, 'corpus', 'a.md');
    const other = join(fx.dir, 'corpus', 'b.md');
    const t0 = NOW - 3600e3;
    writeLog(fx, [
      row({ ts: new Date(t0).toISOString(), session_id: 'sidone', files: [target] }),
      row({ ts: new Date(t0 + 3600).toISOString(), session_id: 'sidone', files: [other] }),
      row({ ts: new Date(t0).toISOString(), session_id: 'sidgone', files: [target] }),
    ]);
    const proj = join(fx.dir, '.claude', 'projects', 'proj-a');
    mkdirSync(proj, { recursive: true });
    const readAt = (ms, file) => JSON.stringify({
      timestamp: new Date(ms).toISOString(),
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: file } }] },
    });
    writeFileSync(join(proj, 'sidone.jsonl'), [
      readAt(t0 + 120e3, target), // within 10 minutes of the first row, a returned file
      readAt(t0 + 45 * 60e3, other), // too late for the second row
    ].join('\n'));
    const r = search(fx, ['stats']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /follow-up read rate: 50\.0% \(1 of 2 searches with hits were followed by a Read of a returned file within 10 minutes; 1 more had no transcript on this machine\)/);
  } finally { fx.cleanup(); }
});

test('stats with no log says so', () => {
  const fx = makeFixture();
  try {
    const r = search(fx, ['stats']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /no logged searches/);
  } finally { fx.cleanup(); }
});
