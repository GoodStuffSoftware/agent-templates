// One unreadable file is named or counted by each reader converted to the shared line reader
// (scripts/lib/read-lines.mjs). Tiny fixtures; the failure is injected by making open() fail for
// a file name, so no real unreadable file is needed (that cannot be made portably).
import './isolate.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanCorpus } from '../scripts/lib/transcripts.mjs';
import { scanPollGuardEpisodes } from '../scripts/lib/poll-guard-report.mjs';
import { scanTranscripts as ledgerScan } from '../scripts/lib/feature-ledger-lib.mjs';
import { readSpawnRows } from '../scripts/lib/decision-register.mjs';
import { handlerFailureRows } from '../scripts/release-watch.mjs';
import { readLinesCounted, unreadNote } from '../scripts/lib/read-lines.mjs';

const ONE = '{"type":"user","timestamp":"2026-10-09T10:00:00Z","uuid":"u1","message":{"role":"user","content":"hi"}}\n';

// open() fails with EIO for any path that ends with `name`; every other path opens as usual.
function failOpenFor(name) {
  const real = fs.openSync;
  const m = mock.method(fs, 'openSync', (p, ...rest) => {
    if (typeof p === 'string' && p.endsWith(name)) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return real(p, ...rest);
  });
  syncBuiltinESMExports();
  return () => { m.mock.restore(); syncBuiltinESMExports(); };
}

function withRoot(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unread-'));
    try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

function twoFiles(root) {
  mkdirSync(join(root, 'projA'), { recursive: true });
  writeFileSync(join(root, 'projA', 'good.jsonl'), ONE);
  writeFileSync(join(root, 'projA', 'bad.jsonl'), ONE);
}

test('the shared note: nothing for 0, a count and names otherwise', () => {
  assert.equal(unreadNote([]), '');
  assert.equal(unreadNote([{ file: 'a/b/x.jsonl', why: 'EIO' }]), '1 file not read: x.jsonl');
});

test('a directory named like a log is one unread file, a missing log is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unread-'));
  try {
    mkdirSync(join(dir, 'spawns.jsonl'));
    const unread = [];
    assert.deepEqual([...readLinesCounted(join(dir, 'spawns.jsonl'), { unread })], []);
    assert.deepEqual([...readLinesCounted(join(dir, 'missing.jsonl'), { unread })], []);
    assert.equal(unread.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('transcripts scanCorpus: the failed file counts once as not read', withRoot(async (root) => {
  twoFiles(root);
  const restore = failOpenFor('bad.jsonl');
  try {
    const scan = await scanCorpus({ root });
    assert.equal(scan.filesRead, 1);
    assert.equal(scan.unread.length, 1);
    assert.match(scan.unreadNote, /^1 file not read: bad\.jsonl/);
  } finally { restore(); }
}));

test('poll-guard report: the failed file counts once as not read and is named', withRoot(async (root) => {
  twoFiles(root);
  const restore = failOpenFor('bad.jsonl');
  try {
    const r = await scanPollGuardEpisodes({ root });
    assert.equal(r.filesRead, 1);
    assert.match(r.unreadNote, /^1 file not read: bad\.jsonl/);
  } finally { restore(); }
}));

test('feature ledger scan: the failed file is unread, not read', withRoot(async (root) => {
  twoFiles(root);
  const restore = failOpenFor('bad.jsonl');
  try {
    const r = await ledgerScan({ root, since: 0, until: Date.now() + 1e9 });
    assert.equal(r.unread.length, 1);
    assert.equal(r.files, 1);
    assert.match(r.unreadNote, /^1 file not read: bad\.jsonl/);
  } finally { restore(); }
}));

test('decision register: an unreadable spawns log is named, the readable rows stay', withRoot(async (dir) => {
  const unread = [];
  mkdirSync(join(dir, 'spawns.jsonl')); // a directory named like the log
  assert.deepEqual(readSpawnRows(join(dir, 'spawns.jsonl'), { unread }), []);
  assert.equal(unread.length, 1);
  assert.match(unreadNote(unread), /^1 file not read: spawns\.jsonl/);
}));

test('release watch: an unreadable hook-timing log is named', withRoot(async (dir) => {
  writeFileSync(join(dir, 'hook-timing.jsonl'), '');
  mkdirSync(join(dir, 'hook-timing.1.jsonl')); // a directory named like a rotated log
  const unread = [];
  assert.deepEqual(handlerFailureRows(dir, unread), []);
  assert.equal(unread.length, 1);
  assert.match(unreadNote(unread), /hook-timing\.1\.jsonl/);
}));
