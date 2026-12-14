// Guard: a script that measures usage, transcripts or telemetry logs reads them through scripts/lib/read-lines.mjs,
// so a file that cannot be read is counted and named, never skipped without a word.
// The scanner (tests/fixtures/reader-guard/scan.mjs) works from source text; a new script is covered with no registration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import './isolate.mjs';
import { scanSource } from './fixtures/reader-guard/scan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, '..', 'scripts');

const ADVICE = {
  'whole-read': 'a log read whole inside a try whose catch neither counts, reports nor rethrows; read it with readLinesCounted from scripts/lib/read-lines.mjs and report unreadNote(), or count the failure and say so',
  'silent-limit': 'a size or byte limit that only skips; count what was left out and report it (unreadNote), or read through readLines from scripts/lib/read-lines.mjs, which has no size limit',
  'own-reader': 'a line reader of its own; use readLines or readLinesCounted from scripts/lib/read-lines.mjs',
  'swallowed-read': 'readLines or readRecords inside a try whose catch neither counts, reports nor rethrows; count the file in an unread list and say so (unreadNote), or let a non-ENOENT error through',
};

export function describeFinding(f) {
  return `${f.file}:${f.line}  ${f.kind}: ${f.text}\n    wrong: ${ADVICE[f.kind]}`;
}

// Exceptions: file (relative to scripts/), kind, one-line reason. An entry that matches nothing fails.
const EXCEPTIONS = [
  { file: 'lib/live-capacity.mjs', kind: 'whole-read', reason: 'queue admission reads a small rotated log and falls back safely' },
  { file: 'lib/daily-checkup.mjs', kind: 'own-reader', reason: 'byte-offset reader, resumes from a stored offset' },
  { file: 'lib/daily-checkup.mjs', kind: 'whole-read', reason: 'rewrites its own small history file' },
  { file: 'release-watch.mjs', kind: 'own-reader', reason: 'reads only the tail it needs; errors are counted' },
  { file: 'lib/knowledge-cost.mjs', kind: 'whole-read', reason: 'knowledge scripts are not converted yet' },
  { file: 'lib/knowledge-cost.mjs', kind: 'own-reader', reason: 'knowledge scripts are not converted yet' },
  { file: 'lib/knowledge-replay.mjs', kind: 'own-reader', reason: 'knowledge scripts are not converted yet' },
  { file: 'artifact-watch.mjs', kind: 'whole-read', reason: 'reads its own small alerts log' },
  { file: 'lib/api-credits.mjs', kind: 'whole-read', reason: 'reads its own small rejects log' },
  { file: 'lib/api-credits.mjs', kind: 'silent-limit', reason: 'limit on its own small rejects log' },
  { file: 'lib/cache-advisor.mjs', kind: 'whole-read', reason: 'reads benchmark output it wrote itself' },
];

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'node_modules' ? [] : walk(p);
    return p.endsWith('.mjs') ? [p] : [];
  });
}

function scanTree() {
  const out = [];
  for (const f of walk(SCRIPTS)) {
    const rel = relative(SCRIPTS, f).replace(/\\/g, '/');
    out.push(...scanSource(readFileSync(f, 'utf8'), { relFile: rel }));
  }
  return out;
}

const fx = {
  // (a) whole read, swallowing catch
  whole: `import { readFileSync } from 'node:fs';
export function loadTranscripts(files) {
  const rows = [];
  for (const f of files) {
    try {
      const text = readFileSync(f, 'utf8');
      for (const l of text.split('\\n')) rows.push(JSON.parse(l));
    } catch { continue; }
  }
  return rows;
}
`,
  // (b) a limit that only skips
  limit: `import { statSync, openSync } from 'node:fs';
export function telemetrySamples(path) {
  const st = statSync(path);
  if (st.size > 32 * 1024 * 1024) return [];
  return [openSync(path, 'r')];
}
`,
  // (c) own line reader
  own: `import { readSync, openSync } from 'node:fs';
export function transcriptLines(path) {
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(65536);
  const out = [];
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    let at = 0;
    while ((at = buf.indexOf(10, at)) >= 0) { out.push(at); at++; }
  }
  return out;
}
`,
  // (c2) the same reader behind a for loop with an init and a step
  ownFor: `import { readSync, openSync } from 'node:fs';
export function transcriptTimes(path) {
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(65536);
  const out = [];
  for (let pos = 0; ; pos += 1) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    const at = buf.indexOf(10);
    if (at >= 0) out.push(at);
  }
  return out;
}
`,
  // the shape of the calibrator's old read: a whole read in a try with an empty catch, then cut at newlines by hand
  calibrator: `import { readFileSync, statSync } from 'node:fs';
export function scanTranscripts(files) {
  const recs = new Map();
  for (const f of files) {
    let txt;
    try { txt = readFileSync(f, 'utf8'); } catch { continue; }
    let pos = 0;
    while (pos < txt.length) {
      let nl = txt.indexOf('\\n', pos);
      if (nl < 0) nl = txt.length;
      const l = txt.slice(pos, nl);
      pos = nl + 1;
      if (!l) continue;
      recs.set(l, JSON.parse(l));
    }
  }
  return recs;
}
`,
  // readLines inside a try whose catch returns nothing: the error the reader throws turns back into silence
  swallowed: `import { readLines } from './lib/read-lines.mjs';
export function telemetryRows(file) {
  try {
    const out = [];
    for (const l of readLines(file)) out.push(JSON.parse(l));
    return out;
  } catch { return []; }
}
`,
  // the same read, the catch lets everything but a missing file through
  rethrown: `import { readLines } from './lib/read-lines.mjs';
export function telemetryRows(file) {
  try {
    const out = [];
    for (const l of readLines(file)) out.push(JSON.parse(l));
    return out;
  } catch (e) { if (e && e.code === 'ENOENT') return []; throw e; }
}
`,
  clean: `import { readLinesCounted, unreadNote } from './lib/read-lines.mjs';
export function loadTranscripts(files) {
  const rows = [];
  const unread = [];
  for (const f of files) {
    const r = readLinesCounted(f);
    for (const l of r.lines) rows.push(JSON.parse(l));
    if (r.unread) unread.push(f);
  }
  return { rows, note: unreadNote(unread) };
}
`,
};

function kinds(src) {
  return scanSource(src, { relFile: 'fixture.mjs' }).map((f) => f.kind);
}

test('fixture (a): a whole read with a swallowing catch is caught', () => {
  assert.ok(kinds(fx.whole).includes('whole-read'));
});

test('fixture (b): a limit that only skips is caught', () => {
  assert.ok(kinds(fx.limit).includes('silent-limit'));
});

test('fixture (c): an own line reader is caught', () => {
  assert.ok(kinds(fx.own).includes('own-reader'));
});

test('fixture (c2): an own line reader behind a for loop with an init and a step is caught', () => {
  assert.ok(kinds(fx.ownFor).includes('own-reader'));
});

test('fixture (d): readLines in a try whose catch only returns is caught; one that rethrows what is not ENOENT passes', () => {
  assert.ok(kinds(fx.swallowed).includes('swallowed-read'));
  assert.deepEqual(kinds(fx.rethrown), []);
});

test('fixture: the calibrator old read shape is caught', () => {
  assert.ok(kinds(fx.calibrator).includes('whole-read'));
});

test('fixture: a reader on the shared line reader passes', () => {
  assert.deepEqual(kinds(fx.clean), []);
});

test('fixture: a catch that counts the failure is not a finding', () => {
  const src = fx.whole.replace('catch { continue; }', 'catch { unread++; continue; }').replace('const rows = [];', 'const rows = []; let unread = 0;');
  assert.deepEqual(kinds(src), []);
});

test('failure message names file, line, problem and the replacement', () => {
  const [f] = scanSource(fx.whole, { relFile: 'x.mjs' });
  const msg = describeFinding(f);
  assert.match(msg, /^x\.mjs:\d+ {2}whole-read:/);
  assert.match(msg, /wrong: .*read-lines\.mjs/);
});

test('the whole tree passes outside the exception list', () => {
  const found = scanTree();
  const fresh = found.filter((f) => !EXCEPTIONS.some((e) => e.file === f.file && e.kind === f.kind));
  assert.deepEqual(fresh.map(describeFinding), [], `readers that skip unreadable files silently:\n${fresh.map(describeFinding).join('\n')}`);
});

test('every exception still matches something', () => {
  const found = scanTree();
  const stale = EXCEPTIONS.filter((e) => !found.some((f) => f.file === e.file && f.kind === e.kind));
  assert.deepEqual(stale.map((e) => `${e.file} ${e.kind}: ${e.reason}`), [], 'exception entries that match nothing any more: remove them');
});
